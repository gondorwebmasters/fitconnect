const { TestEnvironment } = require('jest-environment-node');

/**
 * Entorno para comprobar que un cálculo no depende de la zona del servidor: el
 * spec corre como en un servidor en UTC. Se pide con el docblock
 * `@jest-environment ./jest.environment.utc.js`.
 *
 * La zona se fija aquí, y no en el spec, porque dentro de Jest `process.env` es
 * una copia y cambiarla no afecta a `Date`.
 */
module.exports = class UtcEnvironment extends TestEnvironment {
  async setup() {
    this.previousZone = process.env.TZ;
    process.env.TZ = 'UTC';
    await super.setup();
  }

  async teardown() {
    await super.teardown();
    if (this.previousZone === undefined) delete process.env.TZ;
    else process.env.TZ = this.previousZone;
  }
};
