// 每日精选上线后，盘中推送默认只留在网页、不推送 Telegram。
// 测试盘中推送本身的用例要明确打开这些开关。
export const INTRADAY_TELEGRAM_ON = Object.freeze({
  potential_alerts_telegram: true,
  volume_alerts_telegram: true,
  gain_alerts_telegram: true,
  gain_5d_alerts_telegram: true,
  gain_20d_alerts_telegram: true,
});
