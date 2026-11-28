import { createDatabase } from './db.js';
import { buildCloudApp } from './app.js';

async function main() {
  const port = Number(process.env.PORT || 43120);
  const db = await createDatabase(process.env.DATABASE_URL);
  const app = await buildCloudApp(db);
  await app.listen({ host: '0.0.0.0', port });
  console.log(`Gemini Bots Cloud API listening on 0.0.0.0:${port}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
