import { MikroORM } from '@mikro-orm/core';
import express, { NextFunction, Request, Response, Router } from 'express';
import { rateLimit } from 'express-rate-limit';

import { OidcProvider } from '../config/oidc';
import { User } from '../entities/User';
import {
  renderConsentPage,
  renderLoginPage,
} from '../oidc/interaction.templates';

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Demasiados intentos. Inténtalo de nuevo en unos minutos.',
});

/** Cabeceras para páginas con formularios de credenciales. */
function secureHeaders(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  res.setHeader('X-Frame-Options', 'DENY');
  next();
}

/**
 * Rutas de interacción de oidc-provider (`/interaction/:uid`): login y
 * consentimiento. Llevan su propio parser `urlencoded`; deben montarse antes
 * de `express.json()` global.
 */
export function createOidcInteractionRouter(
  orm: MikroORM,
  provider: OidcProvider
): Router {
  const router = Router();
  router.use(secureHeaders);
  router.use(express.urlencoded({ extended: false }));

  /** Concede los scopes/claims que faltan y cierra la interacción. */
  async function finishConsent(
    req: Request,
    res: Response,
    details: any
  ): Promise<void> {
    const { prompt, params, session, grantId } = details;
    const grant = grantId
      ? await provider.Grant.find(grantId)
      : new provider.Grant({
          accountId: session.accountId,
          clientId: params.client_id,
        });

    if (prompt.details.missingOIDCScope) {
      grant.addOIDCScope(prompt.details.missingOIDCScope.join(' '));
    }
    if (prompt.details.missingOIDCClaims) {
      grant.addOIDCClaims(prompt.details.missingOIDCClaims);
    }
    if (prompt.details.missingResourceScopes) {
      for (const [indicator, scopes] of Object.entries(
        prompt.details.missingResourceScopes
      )) {
        grant.addResourceScope(indicator, (scopes as string[]).join(' '));
      }
    }

    await provider.interactionFinished(
      req,
      res,
      { consent: { grantId: await grant.save() } },
      { mergeWithLastSubmission: true }
    );
  }

  router.get('/:uid', async (req, res, next) => {
    try {
      const details = await provider.interactionDetails(req, res);
      const { uid, prompt, params } = details;
      const client = await provider.Client.find(params.client_id);

      if (prompt.name === 'login') {
        return res.send(
          renderLoginPage({ uid, clientName: client?.clientName })
        );
      }

      if (prompt.name === 'consent') {
        // Clientes propios: sin pantalla de consentimiento.
        if (client?.['first_party'] === true) {
          return await finishConsent(req, res, details);
        }
        return res.send(
          renderConsentPage({
            uid,
            clientName: client?.clientName ?? params.client_id,
            scopes: (prompt.details.missingOIDCScope ?? []) as string[],
          })
        );
      }

      return res.status(400).send('Interacción no soportada');
    } catch (err) {
      next(err);
    }
  });

  router.post('/:uid/login', loginLimiter, async (req, res, next) => {
    try {
      const details = await provider.interactionDetails(req, res);
      const { uid, prompt, params } = details;
      if (prompt.name !== 'login') {
        return res.status(400).send('Interacción no soportada');
      }

      const identifier = String(req.body.identifier ?? '').trim();
      const password = String(req.body.password ?? '');
      const client = await provider.Client.find(params.client_id);

      // Mensaje genérico: no revela si la cuenta existe.
      const fail = () =>
        res.status(401).send(
          renderLoginPage({
            uid,
            clientName: client?.clientName,
            identifier,
            error: 'Credenciales incorrectas.',
          })
        );

      if (!identifier || !password) return fail();

      const user = await orm.em
        .fork()
        .findOne(
          User,
          {
            $or: [
              { email: { $in: [identifier, identifier.toLowerCase()] } },
              { nickname: identifier },
            ],
          },
          { populate: ['password'], filters: false }
        );

      if (!user || !user.isActive || user.isBlocked) return fail();
      if (!(await user.checkPassword(password))) return fail();

      await provider.interactionFinished(
        req,
        res,
        { login: { accountId: user.id } },
        { mergeWithLastSubmission: false }
      );
    } catch (err) {
      next(err);
    }
  });

  router.post('/:uid/confirm', async (req, res, next) => {
    try {
      const details = await provider.interactionDetails(req, res);
      if (details.prompt.name !== 'consent') {
        return res.status(400).send('Interacción no soportada');
      }
      await finishConsent(req, res, details);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:uid/abort', async (req, res, next) => {
    try {
      await provider.interactionFinished(
        req,
        res,
        {
          error: 'access_denied',
          error_description: 'El usuario canceló la autorización',
        },
        { mergeWithLastSubmission: false }
      );
    } catch (err) {
      next(err);
    }
  });

  return router;
}
