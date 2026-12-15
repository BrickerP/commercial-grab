import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

// 直接核对流水线刚构建的 CLI。刻意使用不符合观察要求的库名，必须在读库之前停止。
test('CLI 内部异常以非零退出，帮助页仍然成功', () => {
  const entry = resolve(__dirname,'../dist/cli.js');
  const run = (...args: string[]) => spawnSync(process.execPath,[entry,...args],{
    timeout:25_000, encoding:'utf8', env:{ NODE_ENV:'test', PATH:process.env.PATH,
      MEDO_RADAR_DB_DATABASE:'radar_test_cli_exit', MEDO_CH_HOST:'127.0.0.1', MEDO_CH_PORT:'1',
      MEDO_RADAR_SCHEDULER:'0', MEDO_RADAR_AUTO_DDL:'0' },
  });
  const help = run('observe','--help');
  expect(help.stdout).toContain('--until');
  expect(help.status).toBe(0);
  const rejected = run('observe','unused-baseline.json','--days','1');
  expect(rejected.stderr).toContain('只能连接隔离验证库');
  expect(rejected.status).toBe(1);
});
