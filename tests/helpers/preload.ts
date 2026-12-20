// Keep test output clean and make sure no test ever picks up a real bot token.
process.env.LOG_LEVEL = process.env.TEST_LOG_LEVEL ?? "silent";
delete process.env.TELEGRAM_BOT_TOKEN;
