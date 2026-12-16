import { Migration } from '@mikro-orm/migrations';

/**
 * Amplía `notification.message` de `varchar(255)` a `text`.
 *
 * El formulario de difusión del backoffice permite mensajes de hasta 400
 * caracteres; con 256 o más, Postgres rechazaba la inserción y la mutation
 * `sendNotification` fallaba entera sin enviar ningún push. La longitud
 * máxima ahora la valida el servidor (`NOTIFICATION_LIMITS`).
 *
 * Pasar a `text` no reescribe datos ni pierde nada.
 */
export class Migration20261215120000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(
      `alter table "notification" alter column "message" type text using ("message"::text);`
    );
  }

  override async down(): Promise<void> {
    // Volver a 255 recorta los mensajes más largos: sin `left()` la
    // migración fallaría en cuanto exista uno.
    this.addSql(
      `alter table "notification" alter column "message" type varchar(255) using (left("message", 255));`
    );
  }
}
