# Project Delivery & Release Requirements

All coding agents working on `uni-dl` MUST follow these rules without exception:

## 1. 改动边界与核心不变量
- 仅完成用户要求的改动，保持其他已有功能与行为不被破坏。
- 保持 `extension/dock.js` 零 `.innerHTML`（兼容 Chrome Trusted Types CSP）。
- 保持 Chrome/Edge 与 Firefox 128+ MV3 双端兼容（通过 `scripts/build_extensions.py` 生成双包，Firefox 包自动剔除 `offscreen`、`downloads.ui` 与 `offscreen.*`）。
- 严禁将密钥、个人 Cookie、日志或 `dist/` 打包产物提交到 Git 仓库。

## 2. 版本号同步与递增
- 每轮涉及功能、修复或脚本的代码改动（`src/`、`extension/`、`scripts/`、`install.*`），交付前必须递增版本号：默认递增补丁位（patch），仅在用户明确要求时递增次版本或主版本。
- 必须确保以下三处版本号完全一致：
  - `pyproject.toml` 中的 `version`
  - `src/uni_dl/__init__.py` 中的 `__version__`
  - `extension/manifest.json` 中的 `version`
- 禁止复用或覆盖已发布过的版本号和 Git Tag 来交付新的代码改动。

## 3. 发布前必跑验证
提交与发布前必须实际执行以下检查，且不得虚报未运行的测试：
1. 扩展脚本语法与清单校验：
   - `node --check extension/dock.js` 与 `node --check extension/panel.js`
   - 对 `extension/` 下所有 ESM 模块（`mp4_audio.js`、`gif_encoder.js`、`ugoira.js`、`standalone.js`、`media_worker.js`、`offscreen.js`、`background.js` 及新增模块）执行 `node --input-type=module --check`
   - 校验 `extension/manifest.json` 为合法 JSON
2. 全量测试：运行 `pytest -v` 并确保全部通过（UI / 拖放 / 主题 / 动图相关改动须包含对应的无头浏览器与 Node 回归测试）。

## 4. 打包发行版产物
每次发布必须从仓库根目录重新构建双端扩展压缩包：
```bash
python scripts/build_extensions.py --out dist
```
确认生成并校验以下两个文件（命名须保持与 `src/uni_dl/updater.py` 匹配）：
- `dist/uni-dl-extension-v<version>.zip`（Chrome / Edge MV3）
- `dist/uni-dl-extension-firefox-v<version>.zip`（Firefox 128+ MV3）

## 5. 提交 GitHub、打 Tag 与发布正式 Release（无需等待用户催促）
每轮改动完成并验证通过后，自动执行以下完整发布流程：
1. 将代码改动提交至 `main` 分支并推送：`git push origin main`。
2. 基于已推送的提交创建语义化标签 `v<version>`（必须匹配 `^v\d+\.\d+\.\d+(?:\.\d+)?$`，以兼容自动更新器）并推送：`git tag -a v<version> -m "Release v<version>" && git push origin v<version>`。
3. 使用 `gh release create` 发布**正式版** GitHub Release（禁止设为 draft 或 prerelease，否则自动更新检测会忽略），附上简明清晰的中文更新日志与验证摘要，并上传两个扩展压缩包作为 Release 附件：
   ```bash
   gh release create v<version> \
     dist/uni-dl-extension-v<version>.zip \
     dist/uni-dl-extension-firefox-v<version>.zip \
     --title "v<version> - <简明标题>" \
     --notes "<更新内容与验证摘要>"
   ```
4. 通过 `gh release view v<version>` 确认 Release 已公开且两个 `.zip` 附件上传完整，并检查 GitHub Actions CI 状态。

## 6. 交付汇报要求
结束前必须向用户明确汇报：
- 版本号、Git 提交哈希与 Tag（`v<version>`）
- GitHub Release 链接及已上传的发行版附件名称与体积
- 实际执行过的测试与检查结果，以及任何客观验证限制（如未在真机 macOS/Linux/Firefox 实测）
