export interface Env {
  DB: D1Database
  ASSETS: Fetcher
  /** Orígenes desde los que aceptamos formularios, separados por coma. */
  ALLOWED_ORIGINS: string
  /** Secretos opcionales. Sin ellos, las integraciones con terceros se omiten. */
  CLINICA_API_KEY?: string
  CLINICA_API_URL?: string
  /** API de Derechos de Privai (derechos.privai.cl) a la que el Worker de derechos ARSOP pide sus tareas (src/derechos.ts). */
  PRIVAI_API_URL: string
  /** Clave del Worker registrado en Privai (worker_…). Sin ella, el Worker no hace nada. */
  PRIVAI_AGENT_KEY?: string
}
