import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { CommandFactory } from 'nest-commander';
import { CoreModule } from './app.module';
import { COMMANDS } from './commands/commands';

@Module({ imports: [CoreModule], providers: COMMANDS })
class CliModule {}

CommandFactory.run(CliModule, {
  logger: ['error', 'warn'],
  // nest-commander 默认只把命令内部的异常打印到 stderr，外层仍会得到 0。
  // 重新抛出，让 CommandFactory 先执行 finally 关闭资源，再由本进程报告失败。
  serviceErrorHandler: (error) => { throw error; },
  // --help / --version 会以 CommanderError(exitCode 0) 结束，不是失败
  errorHandler: (e: any) => { if (e?.exitCode === 0) process.exit(0); console.error(e?.message ?? e); process.exit(1); },
}).catch((e) => { console.error(e); process.exit(1); });
