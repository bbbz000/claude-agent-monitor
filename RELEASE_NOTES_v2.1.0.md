# Claude Agent Monitor v2.1.0

## 新增

- **DeepSeek Harness（dsh）数据源**：读投影缓存 + 会话 mtime 判活，支持 WORKING / WAITING / DONE 状态、模型短名、上下文占用进度、细粒度活动（执行命令 / AI 思考中等，Node ≥ 22.15 时经 zstd 尾部窗口解压增强）；与 Claude、OpenCode 混排显示
- **ESP32-C6 状态灯**：外设灯内置进 exe，插上即用；板载灯呼吸/快闪动效 + 看门狗自动熄灭
- **CPU_SHOW 初代板**：左右灯 + DAC 指针表头驱动
- **ESP32-S3-RLCD-4.2 屏幕板**：完整固件 + PC 端驱动——会话行状态反显、上下文占用进度条、消失倒计时存活条、模型/来源药丸、待机大时钟、鼠标键盘唤醒、CPU/内存仪表
- **任务栏小条**：右键菜单「显示气泡」开关

## 修复

- 沙箱类虚拟机（Codex sandbox 等）下 electron 无报错秒退：启动命令加 `--no-sandbox`
- 启动链加固：托盘最先创建、各子系统独立容错；新增 `startup.log` 启动诊断日志
- 启动脚本在 GBK 控制台下解析错乱（全部重写为纯 ASCII + CRLF）；清除 Electron 宿主注入的 `ELECTRON_RUN_AS_NODE`

## 下载

- `ClaudeAgentMonitor-2.1.0-portable.exe`：Windows 免安装绿色版，双击即用，无需装 Node、不写注册表
- 想启动时不弹黑色控制台窗口：双击 `scripts/start-bar-hidden.vbs`（源码运行时）

## 从源码运行

```bash
npm install          # 仅小条版需要（终端面板零依赖）
npm run bar          # 任务栏小条
npm run monitor      # 终端面板
npm run sessions     # 历史会话列表
npm run dist         # 打包 exe
```

## 要求

- Node.js ≥ 18（终端面板零第三方依赖；细粒度活动需 Node ≥ 22.15）
- Windows（小条版基于 Electron，多屏任务栏定位针对 Windows 优化）

---

🔒 隐私：本工具**只读取**本地会话文件与投影缓存用于判活，绝不修改、不联网上传。
