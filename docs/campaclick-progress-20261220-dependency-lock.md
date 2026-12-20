# Auditoría de dependencias — 2026-12-20

Inspección de solo lectura: HEAD dev `ccb7d26e31337f78bdeec7bdd93bcfefe6db0618`; Railway producción SUCCESS `9b62200b2d909371bd7feab1f4796793ed84e72e`, staging SUCCESS `ac57ad39a8cf4d87a0f309141e8924f7f6924165` (rama feature/sinuano-admin-staging-20261017). Supabase producción ACTIVE_HEALTHY, staging INACTIVE.

Se analizaron como JSON ambos package-lock.json y se enumeraron las entradas packages que terminan en /body-parser. Desarrollo: una entrada, 1.20.9 (blob 9445b816da6c575887adda945f6446169fcf21b0). Commit desplegado en producción: una entrada, 1.20.8. Esto confirma discrepancia en lockfiles, no la versión instalada en runtime ni la explotabilidad. No se ejecutó npm audit ni pruebas funcionales. No se modificó producción ni staging.

Pendiente: comprobar runtime sin cambios, incorporar prueba de regresión de lockfile en CI aislado y validar Wompi Sandbox cuando sea posible. Cualquier despliegue productivo requiere autorización expresa.
