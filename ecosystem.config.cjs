// @ts-check
/**
 * PM2 啟動設定（HISP - 人事勞健保加退拆帳系統）。
 *
 * 使用方式（在專案根目錄）：
 *   npm run build              先建置前端到 server/public
 *   npm run pm2:start          啟動（或 pm2 start ecosystem.config.cjs）
 *   npm run pm2:restart        更新程式後重新啟動
 *   npm run pm2:logs           查看日誌
 *
 * 注意：
 *  - 只能跑 1 個 instance（fork 模式）：驗證碼、登入速率限制、JWT 登出黑名單都存在記憶體，
 *    開 cluster 多個 instance 會導致驗證碼驗不到、限制失效；SQLite 也不適合多程序同時寫入。
 *  - 設定值（PORT、資料庫、JWT_SECRET、PORTAL_API_KEY…）一律讀專案根目錄的 .env，
 *    這裡不放任何機密；修改 .env 後執行 npm run pm2:restart 生效。
 *  - 檔案為 .cjs：根目錄 package.json 是 "type": "module"，PM2 設定檔需用 CommonJS。
 */
const path = require('node:path');

module.exports = {
  apps: [
    {
      name: 'hisp',
      cwd: path.join(__dirname, 'server'),
      script: 'src/index.js',
      interpreter: 'node',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      // 連續快速崩潰時逐步拉長重啟間隔，避免狂刷
      exp_backoff_restart_delay: 1000,
      min_uptime: '10s',
      max_restarts: 10,
      kill_timeout: 5000,
      env: {
        NODE_ENV: 'production',
      },
      out_file: path.join(__dirname, 'logs', 'hisp-out.log'),
      error_file: path.join(__dirname, 'logs', 'hisp-error.log'),
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      time: false,
    },
  ],
};
