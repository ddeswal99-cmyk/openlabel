// Regenerates plugin.schema.json from the validator's constants (run after `npm run build -w @openlabel/plugin-api`).
// The test suite fails if the schema and the validator disagree on the top-level fields.
import { writeFileSync } from 'node:fs';
import { ACTIVATION_EVENTS, CONTRIBUTION_RUNTIME, PERMISSIONS } from '../dist/index.js';

const path = { type: 'string', pattern: '^(?!/)(?!.*\\.\\.)(?!.*\\\\)[^:]+$' };
const contribution = {
  type: 'array', maxItems: 200,
  items: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' } } },
};
const schema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://openlabel.dev/schemas/plugin.schema.json',
  title: 'OpenLabel plugin manifest (plugin.json)',
  type: 'object',
  required: ['id', 'version', 'displayName', 'engines', 'apiVersion'],
  properties: {
    $schema: { type: 'string' },
    id: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,48}\\.[a-z0-9][a-z0-9-]{0,48}$', description: 'publisher.name' },
    version: { type: 'string', description: 'Semantic version' },
    displayName: { type: 'string', maxLength: 100 },
    description: { type: 'string', maxLength: 1000 },
    publisher: { type: 'string', maxLength: 50 },
    license: { type: 'string' },
    author: { type: 'string' },
    homepage: { type: 'string' },
    icon: { ...path, description: 'Relative .svg or .png' },
    categories: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 40 } },
    engines: { type: 'object', required: ['openlabel'], properties: { openlabel: { type: 'string', description: 'Semver range, e.g. ">=0.3.0 <1.0.0"' } } },
    apiVersion: { type: 'integer', minimum: 1 },
    main: { type: 'object', additionalProperties: false, properties: { core: path, web: path, server: path } },
    styles: { type: 'array', maxItems: 10, items: path },
    activationEvents: { type: 'array', items: { type: 'string', pattern: `^(${ACTIVATION_EVENTS.map((e) => (e.endsWith(':') ? `${e}.+` : e)).join('|')})$` } },
    permissions: { type: 'array', items: { type: 'string', pattern: `^(${PERMISSIONS.map((p) => p.replace('.', '\\.')).join('|')})(:.+)?$` } },
    dependencies: { type: 'object', additionalProperties: { type: 'string' }, description: 'plugin id (trailing ? = optional) → semver range' },
    extensionPack: { type: 'array', items: { type: 'string' } },
    configuration: {
      type: 'object', required: ['properties'],
      properties: {
        title: { type: 'string' },
        properties: {
          type: 'object',
          additionalProperties: {
            type: 'object', required: ['type'],
            properties: {
              type: { enum: ['string', 'number', 'integer', 'boolean'] }, default: {}, description: { type: 'string' },
              enum: { type: 'array' }, minimum: { type: 'number' }, maximum: { type: 'number' },
              secret: { type: 'boolean' }, scope: { enum: ['server', 'browser'] }, order: { type: 'number' },
            },
          },
        },
      },
    },
    contributes: { type: 'object', properties: Object.fromEntries(Object.keys(CONTRIBUTION_RUNTIME).map((k) => [k, contribution])) },
  },
};
writeFileSync(new URL('../plugin.schema.json', import.meta.url), `${JSON.stringify(schema, null, 2)}\n`);
console.log('wrote plugin.schema.json');
