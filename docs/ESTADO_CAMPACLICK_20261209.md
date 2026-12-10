# CampaClick — seguimiento técnico, 9 de diciembre de 2026

Este documento es un punto de partida para desarrollo aislado, NO una declaración de autorización para modificar producción. Ante discrepancias, verificar código, despliegues y datos reales; la fuente vigente prima sobre este documento.

## Estado observado (consultas de solo lectura)
- Repositorio: `jalc107-arch/promoclaras-v2` (público). Rama `main` commit `9b62200b2d909371bd7feab1f4796793ed84e72e`; GitHub informó `protected:false`.
- Railway producción `promoclaras-v2`: último deployment `04397c51-e74d-4772-a246-ec725f1d0ede`, `SUCCESS`, desde `main`.
- Supabase producción `vrmctjgxvjyxepaefxzu`: `ACTIVE_HEALTHY`.
- Rama de Sinuano/staging `feature/sinuano-admin-staging-20261017` commit `ac57ad39a8cf4d87a0f309141e8924f7f6924165`, Railway staging `15df6020-bbc7-4677-8228-346499450a7a` `SUCCESS`.
- Supabase staging `xooxbkawxrdvlvbvkvjy`: `INACTIVE` a esta fecha; no restaurar automáticamente sin evaluar costo/autorización.
- Producción: 503 órdenes históricas; últimos 30 días 5 nuevas, 4 pagadas con códigos activos y bandera WhatsApp=true, 1 failed sin códigos. 0 pagadas sin códigos activos en últimos 30 días. Dos casos antiguos con `payments.approved` y orden no `paid` requieren clasificación individual.
- Campaña Navidad Millonaria 2026: activa, pública, fecha de sorteo `2026-12-26`, precio COP 20.000 por código, 53 tickets vendidos, 947 disponibles, comisión 5%. `referral_program_enabled=true` aunque se decidió quitar referidos. No cambiar fecha ni referencias comerciales sin verificar términos difundidos y compras existentes.
- **Decisión confirmada por el responsable el 9 de diciembre de 2026:** la fecha oficial de Navidad Millonaria 2026 es **sábado 26 de diciembre de 2026**. Este dato sustituye la referencia histórica al 19 de diciembre de 2026; coincide con el `draw_date=2026-12-26` observado en Supabase producción. **No cambiar la fecha en producción.** La coincidencia con el registro técnico no sustituye verificar las condiciones publicadas si posteriormente surge alguna discrepancia documental.
- Producción tiene `body-parser 1.20.8` en package-lock; staging ya usa 1.20.9; corrección de CVE-2026-111181 / GHSA-27r3-jxmh-p828 pendiente de propuesta aislada y despliegue autorizado.
- Logs Railway detectaron el 30 de noviembre `SyntaxError: Unexpected token '<', '<!DOCTYPE' is not valid JSON`, causa todavía sin demostrar.
- Wompi producción recibe pagos reales para campañas tradicionales; no reconfigurar, no cambiar secretos ni comisión 5%, ni reintentar cobros.

## Continuación autorizada solo en desarrollo
La rama de trabajo segura es `dev/campaclick-integral-20261209`, creada desde la rama de staging. No fusionar con `main`, no modificar la rama conectada a Railway ni tocar producción sin autorización separada.
1. Diagnosticar parser HTML/JSON en rutas de pagos y revisar control de tipos, timeouts, códigos 4xx/5xx; preparar pruebas de regresión.
2. Preparar parche de dependencia `body-parser` sobre versión/producto realmente vigente y pruebas contra campañas tradicionales. No desplegar producción sin aprobación.
3. Revisar estados `paid/failed`, tickets activos, conciliación aprobados sin asignación y reenvíos WhatsApp; diseñar alarma idempotente.
4. Auditar seguridad: repo público, protección de `main`, controles RLS/funciones, exposición de secretos, registros y rotación planificada; no revelar valores sensibles.
5. Revisar interfaz/DB de referidos y las condiciones publicadas de Navidad Millonaria; no hacer cambios comerciales en producción.
6. Mantener Sinuano en régimen de preparación/pruebas; calendario de 28-31 días, premio mayor excluyente, controles administrativos y prohibición de ventas hasta respaldo regulatorio y del procesador específico.
7. Ejecutar tests CI en desarrollo, documentar fallos y decisiones. No atribuir 'verificado funcionalmente' a pruebas solo locales.

## Límites
- Ninguna modificación de `main`, Railway producción, Supabase producción, eventos/pagos reales, Sinuano comercial o FuerzaMarket.
- No incurrir gastos, reactivar proyectos inactivos, desplegar staging o rotar credenciales sin aprobación.
- Registrar cada commit con pruebas, SHA y riesgos.

## Seguimiento 9 de diciembre, 21:45 Colombia
- GitHub: base dev `3cf22b9`, main `9b62200` sin cambios. Supabase producción saludable y staging INACTIVE. Ninguna de las dos cuentas Railway listó proyectos con nombre Promo/Campa; despliegue no confirmado.
- Corrección aislada: recuperación histórica de noviembre reutiliza lector Wompi validado, sin alterar comprobaciones de identidad, importe, moneda o estado. Commit `e6208413a755937de1a0a1c16f49f5767e4f0aa8`. CI pendiente de resultado al registrar. No se ejecutó recuperación ni pago real.
- Riesgo pendiente: recuperación histórica se invoca al arranque y puede procesar referidos; requiere revisión antes de cualquier despliegue. Fecha oficial 26 de diciembre confirmada previamente. Referidos, dependencia productiva y causa de HTML/JSON pendientes de verificación productiva.

## Seguimiento 9 de diciembre, 23:47 Colombia
- Base dev `84a4c91aeb7477bac59fbd7c78176d1a25b23db6`, main `9b62200b2d909371bd7feab1f4796793ed84e72e`. CI anterior exitoso (48459104331). Supabase producción ACTIVE_HEALTHY, staging INACTIVE; Railway no identificado por nombre en ambas cuentas, despliegue no reconfirmado.
- Se retiró exclusivamente el temporizador de arranque de la recuperación histórica del 13 de noviembre, conservando la función para revisión y sin tocar flujos ordinarios de pago. Commit `b1e565e75c46e3bc248a73b346875eca5b82649c`. Regresión estática añadida en `15d0f6ebaca0593ff17513ccd24b4b04c2e91a7c`; nueva CI pendiente de confirmación al registrar. No ejecutar recuperación histórica sin autorización y conciliación individual.
- Dev ya fija body-parser 1.20.9 en package.json; no confundir con parche aplicado a main. Fecha oficial 26 dic permanece vigente; referidos y logs productivos no reconsultados en esta ejecución. Sin cambios de producción ni pagos reales.

## Seguimiento 10 de diciembre, 02:46 Colombia
- Railway identificado como `adequate-vitality`; consulta de despliegues confirma producción SUCCESS desde main `9b62200b2d909371bd7feab1f4796793ed84e72e` y staging SUCCESS desde `feature/sinuano-admin-staging-20261017` SHA `ac57ad39a8cf4d87a0f309141e8924f7f6924165`. No confundir SUCCESS con prueba funcional integral.
- Supabase producción ACTIVE_HEALTHY; staging INACTIVE. No restaurar. Dev base `bd3001d2c03cc8361b00612766cda949b487ac8c`; CI push 48474670818 success (resultado anterior, no nueva ejecución).
- Auditoría estática de index.js: existen controles de cantidad incompleta de códigos alrededor de líneas 2200 y 13360, además de conciliación de pagos verificados. Antes de integrar una alarma, revisar ambos caminos para evitar duplicidad, mutaciones y notificaciones repetidas. No se modificó lógica de negocio en esta ejecución.
- package.json dev fija body-parser 1.20.9; no implica actualización de producción. Fecha pública, referidos y logs no reconsultados en esta ejecución. Sin cambios en producción ni staging, ni pagos reales.

## Seguimiento 10 de diciembre, 04:40 Colombia
- Reconfirmados GitHub dev `82a8297f1c54f39af427b2846df5732d04a9ad7a`, main `9b62200b2d909371bd7feab1f4796793ed84e72e`, Railway producción y staging SUCCESS con los mismos SHA registrados anteriormente; Supabase producción ACTIVE_HEALTHY y staging INACTIVE. CI push 48498561642 completed/success para el SHA dev consultado; no se ejecutaron pruebas nuevas manualmente.
- Auditoría de index.js: finalizePaidOrder (13315–13420) comprueba cantidad existente antes de asignar, pero no vuelve a comprobarla después de assignTicketsToOrder; además no captura el error devuelto por la actualización de orders. El camino WhatsApp (2160–2255) sí relee tickets tras asignar y omite envío si la cantidad difiere, pero puede mutar asignaciones y contadores: no reutilizarlo como detector de solo lectura. Estos son riesgos estáticos, no incidentes demostrados. Revisar contrato de assignTicketsToOrder y concurrencia antes de cambiar el finalizador; probar asignación parcial, error de actualización y reintento concurrente con dobles de prueba. No cambiar el finalizador diario ni comisión.
- Sin cambios de lógica, producción o staging; sin pagos reales. Fecha pública, referidos, dependencia productiva y logs no reconsultados. No restaurar staging.
