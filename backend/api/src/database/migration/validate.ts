import { MigrationEngine } from './migration.engine.js';

const result = await new MigrationEngine().validate();
console.log(JSON.stringify(result, null, 2));
process.exit(result.valid ? 0 : 1);
