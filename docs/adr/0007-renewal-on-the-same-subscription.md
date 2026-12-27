# 0007-renewal-on-the-same-subscription

> **Estado: acordado, implementación en curso.** Reemplaza en parte al
> [ADR 0002](./0002-future-subscriptions-scheduling.md): encadenar un plan por
> tiempo sin hueco deja de ser una Suscripción Futura.

## Contexto

Renovar un **External Plan** (`amount === 0`, la plataforma no cobra) desde la
app crea hoy otra suscripción. No fue una decisión: toda suscripción nace con
`cancelAtPeriodEnd = true` porque la renovación real está sin implementar, y
`createSubscription` con fecha futura era el único camino disponible.

Consecuencias: una membresía continua queda repartida en varias filas, no se
puede contar cuántas veces se renovó, y la app presenta como "continúa" una
suscripción aunque haya días sin acceso antes de la siguiente.

## Decisiones

1. **Renovar es pasar al siguiente periodo en la misma suscripción.** En un
   External Plan lo hace un administrador; da acceso y no confirma ningún pago,
   así que no genera factura ni transacción. Nunca se renueva sola.
2. **La fecha de inicio decide**, sin plazos de gracia. Siendo X el fin del
   último periodo de ese mismo plan:

   | Inicio | Resultado |
   |---|---|
   | = X, aunque ya haya pasado | Renovación |
   | > X | Suscripción nueva, con hueco (Futura si aún no ha llegado) |
   | < X, suscripción vigente | Renovación con recorte (decisión 3) |
   | < X, suscripción caducada | Se rechaza |

   Se mantiene el límite de las retroactivas: el periodo resultante debe acabar
   después de hoy. El calendario propone X y avisa de los días sin acceso.
3. **Recorte.** La suscripción sigue activa hasta la nueva fecha, donde acaba el
   periodo actual y empieza el siguiente. Se avisa al administrador de los días
   que se pierden y se notifica al miembro.
   El fin original se conserva mientras se pueda anular lo que sigue: extender
   suma los días también a él, y fijar otro fin (ajuste de administrador, cambio
   de plan) lo sustituye.
4. **Los Session Packs no se renuevan.** Otro bono del mismo plan es otra
   suscripción; si recorta al vigente, este se cierra en esa fecha y el aviso
   incluye los créditos que se pierden.
5. **Una Cancelación radical no se renueva**: volver es una suscripción nueva.
6. **Como máximo un periodo programado por adelantado**, y se puede anular
   mientras no haya empezado. Anularlo restaura el fin original si hubo recorte.
7. **Cada periodo se guarda como Subscription Period**, con inicio, fin y origen;
   además, la factura en planes cobrados por la plataforma o el precio
   orientativo vigente en los External Plans. `periodCount` se calcula de ahí.
8. **Lo cobrado y lo estimado son dos cifras separadas.** Lo cobrado sale de las
   transacciones; lo estimado, de los periodos por su precio orientativo.
9. **Sin reconstruir el pasado.** Cada fila existente arranca con un periodo; las
   cadenas antiguas se quedan como suscripciones separadas.

## Alternativas descartadas

- **Una suscripción por periodo** (lo actual): mezcla renovación con baja y vuelta.
- **Contador de renovaciones**: duplica un hecho y puede desincronizarse.
- **Contar facturas**: los External Plans no las tienen.
- **Plazo de gracia de 15 días**: la fecha elegida ya expresa la intención.

## Consecuencias

- Hoy una futura debe empezar *después* del día X; la renovación debe admitir X.
- El cron no debe impedir renovar desde X una suscripción que ya cerró al vencer,
  y debe distinguirla de una Cancelación radical (ambas son `CANCELED`).
- El recorte es una excepción a la cancelación solo diferida del ADR 0003: el
  miembro pierde días sin que haya Cancelación radical.
- `periodCount`, la renovación y su anulación amplían el esquema GraphQL: los
  dos fronts deben regenerar tipos.
- El informe de ingresos deja de elegir entre transacciones y estimación.

## Pendiente

- Si **Undo Cancellation** tiene sentido en un External Plan, que nunca se
  renueva solo.
- La renovación automática de los planes cobrados por la plataforma.
