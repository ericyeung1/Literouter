import { createGatewayBackup, restoreGatewayBackup } from '../src/gateway/backup';

const [command, filePath, dataDirArg] = process.argv.slice(2);
const dataDir = dataDirArg || process.env.GATEWAY_DATA_DIR || './data';

if (command === 'backup' && filePath) {
  const summary = createGatewayBackup(dataDir, filePath);
  console.log(JSON.stringify({ ok: true, action: 'backup', ...summary }, null, 2));
} else if (command === 'restore' && filePath) {
  const summary = restoreGatewayBackup(filePath, dataDir);
  console.log(JSON.stringify({ ok: true, action: 'restore', ...summary }, null, 2));
} else {
  console.error(
    'Usage:\n  npx tsx scripts/backup-restore.ts backup <backup-file.json> [data-dir]\n  npx tsx scripts/backup-restore.ts restore <backup-file.json> [data-dir]',
  );
  process.exit(1);
}
