// 升级前后均可读取离线副本，不启动 Hub 或执行迁移。
import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const [source, destination] = process.argv.slice(2);
if (!source || !destination || process.argv.length !== 4) {
  console.error("Usage: node scripts/export-legacy-playbooks.mjs <hub.db copy> <new.json>");
  process.exitCode = 2;
} else {
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    const rows = db.prepare("SELECT * FROM playbooks ORDER BY id").all();
    const data = rows.map(({ steps_json, ...row }) => {
      try {
        const steps = JSON.parse(steps_json);
        if (Array.isArray(steps)) return { ...row, steps };
      } catch {
        // 不在错误日志里打印用户的指令。
      }
      throw new Error(`Invalid playbook steps: ${row.id}`);
    });
    writeFileSync(destination, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    console.log(`Exported ${rows.length} playbooks.`);
  } finally {
    db.close();
  }
}
