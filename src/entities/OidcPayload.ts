import { Entity, Index, PrimaryKey, Property, t, Unique } from '@mikro-orm/core';

/**
 * Almacén genérico del adapter de `oidc-provider`: sesiones, authorization
 * codes, grants, interacciones, refresh tokens, etc. Una fila por
 * (`model`, `id`). No extiende BaseEntity: el id lo dicta la librería.
 */
@Entity()
@Unique({ properties: ['model', 'oidcId'] })
export class OidcPayload {
  @PrimaryKey({ type: t.uuid, defaultRaw: 'gen_random_uuid()' })
  id!: string;

  /** Nombre del modelo de oidc-provider (Session, AuthorizationCode…). */
  @Property({ type: t.string })
  model!: string;

  @Property({ type: t.string })
  oidcId!: string;

  @Property({ type: t.json })
  payload!: Record<string, unknown>;

  @Property({ type: t.string, nullable: true })
  @Index()
  grantId?: string | null;

  @Property({ type: t.string, nullable: true })
  @Index()
  uid?: string | null;

  @Property({ type: t.string, nullable: true })
  @Index()
  userCode?: string | null;

  @Property({ type: t.datetime, nullable: true })
  @Index()
  expiresAt?: Date | null;

  @Property({ type: t.datetime, nullable: true })
  consumedAt?: Date | null;
}
