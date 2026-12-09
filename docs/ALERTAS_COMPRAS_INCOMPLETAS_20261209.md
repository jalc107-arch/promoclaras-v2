# Preparación de alertas de compras incompletas — 9 de diciembre de 2026

## Estado
Preparación **solo en rama `dev/campaclick-integral-20261209`**. No se ejecuta como cron ni consulta Supabase por sí sola. Producción sin modificaciones.

## Motivación
En noviembre, dos órdenes quedaron con un registro interno de pago aprobado, pero sin códigos. Las recuperaciones históricas se terminaron. Para detectar un problema semejante antes de que el administrador lo descubra, se prepara el detector puro `services/orderFulfillmentAnomalies.js`.

## Reglas verificables
- Evaluar solo órdenes con al menos cinco minutos de antigüedad (configurable).
- `paid` con cantidad distinta de tickets `active` respecto a `qty`: alerta crítica.
- `paid` con `whatsapp_sent != true`: alerta de despacho no confirmado, sin afirmar que Meta haya entregado el mensaje al teléfono.
- Pago **interno** `approved` y orden `created/pending/approved`: alerta crítica; **no** es confirmación externa de Wompi.
- Órdenes `failed/defaulted/voided/refunded` no se recuperan automáticamente por esta regla: requieren análisis de estado y conciliación con Wompi.
- Clave idempotente `order_id:type`; ningún nombre, teléfono, referencia de pago, clave o token en la salida.

## Controles aún necesarios para operación real
1. Conectar consultas paginadas **solo lectura** a Supabase, con tiempo y volumen acotados.
2. Hacer deduplicación persistente, auditoría, permisos y rate limit de las notificaciones al administrador.
3. Verificar el estado del pago directamente contra Wompi antes de toda reconciliación o entrega.
4. Probar la cobertura de órdenes de cuotas, reversos, campañas tradicionales y eventos repetidos en staging.
5. Solicitar aprobación separada antes de activar alertas o recuperaciones en producción.

## Validación
Pruebas unitarias: `node --test tests/orderFulfillmentAnomalies.test.js`. La CI de la rama ejecuta `tests/*.js`. Un CI aprobado demuestra pruebas locales, **no** validación end-to-end de venta Wompi ni entrega WhatsApp.
