import { SeedEngine } from './seed.engine.js';

const result = await new SeedEngine().run();
console.log(JSON.stringify(result, null, 2));
