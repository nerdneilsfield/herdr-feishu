#!/usr/bin/env node
// 发布出来的可执行入口（dist/cli.js）。全局安装后 bin 是指向它的符号链接，
// 所以这里无条件启动；argv[1] 的判断在符号链接下不成立。逻辑都在 index.server.ts。
import { runCli } from "./index.server";

runCli().then((code) => {
  process.exitCode = code;
});
