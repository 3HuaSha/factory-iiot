Put a database dump here named `thingsboard.dump`. It is restored automatically on the first `docker compose up`.

The dump contains device credentials, the provision secret and user accounts. **Do not commit it** (`.gitignore` already excludes `*.dump`).

---

把数据库备份放在这里，文件名为 `thingsboard.dump`。第一次运行 `docker compose up` 时会自动恢复。

备份里有设备凭证、自动注册密钥和用户账号。**不要提交到仓库**（`.gitignore` 已经排除了 `*.dump`）。
