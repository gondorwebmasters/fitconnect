import { Migration } from '@mikro-orm/migrations';

/**
 * notification.message pasa de varchar(255) a text: el broadcast del
 * backoffice permite cuerpos de hasta 400 caracteres y el insert fallaba.
 */
export class Migration20261024100000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(
      `alter table "notification" alter column "message" type text using ("message"::text);`
    );
  }

  override async down(): Promise<void> {
    this.addSql(
      `alter table "notification" alter column "message" type varchar(255) using ("message"::varchar(255));`
    );
  }
}
