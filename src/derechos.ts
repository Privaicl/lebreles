import type { Env } from './env'
import { eliminarEnClinica } from './partners/clinica'

// Derechos ARSOP: lebreles es un Worker de Privai (Derechos, derechos.privai.cl). Privai recibe la
// solicitud en su centro de privacidad, verifica a la persona y abre una tarea en el paso de Worker del
// workflow. Cada minuto (cron, ver wrangler.jsonc) lebreles consulta las tareas pendientes, toma las
// suyas por la clave técnica del paso (`step`), las ejecuta aquí y entrega el resultado. Privai nunca
// llama a lebreles.
//   lebreles_recopilar (acceso): entrega todas las filas de la persona
//   lebreles_eliminar (supresión): avisa a la clínica si recibió datos y borra aquí
// Contrato: PRIVAI_API_URL/worker/* con "Authorization: Bearer <PRIVAI_AGENT_KEY>" (una clave worker_…).
// Sin la clave, el Worker no hace nada.
//
// La persona se identifica por su correo (`data.email`, lo que Privai manda si el paso no pide otro
// dato). La Analítica del sitio queda fuera: las visitas solo tienen el id de la cookie lb_vid y no hay
// cómo ligarlas a un correo.

export const CRON_PRIVAI = '* * * * *'
const RECOPILAR = 'lebreles_recopilar'
const ELIMINAR = 'lebreles_eliminar'
const CLAVES = [RECOPILAR, ELIMINAR]
// Privai permite 60 llamadas por minuto por Worker; cada tarea usa 2 (pick-up y complete o fail),
// más el heartbeat y la consulta.
const MAX_TAREAS = 25

type Row = Record<string, unknown>

export type Datos = {
  correo: string
  solicitudes_colonizacion: Row[]
}

export type Supresion = {
  borrados: { solicitudes_colonizacion: number }
  terceros: { clinica: string[] }
}

// Una tarea tal como la entrega Privai (GET /worker/tasks y POST /worker/tasks/:id/pick-up).
export type Tarea = {
  id: string
  step: string
  attempt: number
  request: { id: string; type: string }
  data: Record<string, string>
  status: string
}

// Las únicas razones de falla que Privai acepta; nunca texto libre.
export type Razon = 'SubjectNotFound' | 'Refused' | 'Unavailable' | 'InvalidTask' | 'WorkerError'

// `result` le llega a la persona como archivo de datos. `evidence` queda como Evidencia del paso,
// solo para el equipo, y Privai exige `permanent: true`.
type Entrega =
  | { ruta: 'complete'; body: { result?: { records: Row[] }; evidence?: { permanent: true; text: string } } }
  | { ruta: 'fail'; body: { reason: Razon } }

const CORREO = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

// Los formularios guardan el correo en minúsculas (ver readEmail).
export function normalizarCorreo(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const correo = v.trim().toLowerCase()
  return correo.length <= 254 && CORREO.test(correo) ? correo : null
}

export async function recolectar(db: D1Database, correo: string): Promise<Datos> {
  const solicitudes = await db
    .prepare('SELECT * FROM solicitudes_colonizacion WHERE correo = ? ORDER BY created_at')
    .bind(correo)
    .all<Row>()
  return { correo, solicitudes_colonizacion: solicitudes.results }
}

// Primero avisa a la clínica y solo si responde bien borra aquí. Si falla, no se borra nada
// y Privai puede reintentar: la operación se puede repetir sin efectos raros.
export async function borrar(
  db: D1Database,
  env: Env,
  correo: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean } & Supresion> {
  const solicitudes = await db
    .prepare('SELECT id, compartida_clinica_at FROM solicitudes_colonizacion WHERE correo = ?')
    .bind(correo)
    .all<Row>()

  const clinica = await Promise.all(
    solicitudes.results
      .filter((s) => s.compartida_clinica_at)
      .map((s) => eliminarEnClinica(String(s.id), env, fetchImpl)),
  )
  if (clinica.includes('error')) {
    return { ok: false, borrados: { solicitudes_colonizacion: 0 }, terceros: { clinica } }
  }

  const res = await db.prepare('DELETE FROM solicitudes_colonizacion WHERE correo = ?').bind(correo).run()
  const borrados = { solicitudes_colonizacion: res.meta.changes }
  console.log(JSON.stringify({ evento: 'derechos.supresion', ...borrados }))
  return { ok: true, borrados, terceros: { clinica } }
}

export async function ejecutar(t: Tarea, env: Env, fetchImpl: typeof fetch = fetch): Promise<Entrega> {
  const correo = normalizarCorreo(t.data?.email)
  if (!correo) return { ruta: 'fail', body: { reason: 'InvalidTask' } }

  if (t.step === RECOPILAR) {
    const datos = await recolectar(env.DB, correo)
    // Privai entrega el resultado tal cual a la persona: un record por fila, con su tabla.
    const records = datos.solicitudes_colonizacion.map((fila) => ({ tabla: 'solicitudes_colonizacion', ...fila }))
    return { ruta: 'complete', body: { result: { records } } }
  }
  if (t.step === ELIMINAR) {
    const res = await borrar(env.DB, env, correo, fetchImpl)
    // La clínica no confirmó: no se borró nada en lebreles y el paso falla para revisión.
    if (!res.ok) return { ruta: 'fail', body: { reason: 'Unavailable' } }
    // Sin `result`: la persona no recibe un archivo vacío. Lo borrado queda como Evidencia del paso.
    const text = JSON.stringify({ borrados: res.borrados, terceros: res.terceros })
    return { ruta: 'complete', body: { evidence: { permanent: true, text } } }
  }
  return { ruta: 'fail', body: { reason: 'InvalidTask' } }
}

export async function atenderPrivai(env: Env, fetchImpl: typeof fetch = fetch): Promise<void> {
  if (!env.PRIVAI_AGENT_KEY) return
  const api = (method: 'GET' | 'POST', ruta: string, body?: unknown) =>
    fetchImpl(`${env.PRIVAI_API_URL}/worker${ruta}`, {
      method,
      headers: { authorization: `Bearer ${env.PRIVAI_AGENT_KEY}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).catch(() => null)

  await api('POST', '/heartbeat')
  const res = await api('GET', '/tasks')
  if (!res?.ok) {
    console.log(JSON.stringify({ evento: 'privai.tareas.error', status: res?.status ?? null }))
    return
  }
  const { tasks } = (await res.json()) as { tasks: Tarea[] }
  const nuestras = tasks.filter((t) => CLAVES.includes(t.step)).slice(0, MAX_TAREAS)

  for (const t of nuestras) {
    // 409: otro Worker u otra ejecución ya la tomó.
    const tomada = await api('POST', `/tasks/${t.id}/pick-up`)
    if (!tomada?.ok) continue
    // El pick-up responde la tarea con sus datos leídos de nuevo; si no se puede leer, vale la de la consulta.
    const tarea = ((await tomada.json().catch(() => null)) as Tarea | null) ?? t

    const entrega = await ejecutar({ ...t, ...tarea }, env, fetchImpl).catch(
      (): Entrega => ({ ruta: 'fail', body: { reason: 'WorkerError' } }),
    )
    const fin = await api('POST', `/tasks/${t.id}/${entrega.ruta}`, entrega.body)
    console.log(
      JSON.stringify({ evento: `privai.tarea.${entrega.ruta}`, tarea: t.id, step: t.step, status: fin?.status ?? null }),
    )
  }
}
