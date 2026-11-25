// Bun loads .env into tests. Tests must never reach a real model with the
// owner's keys, so drop them; a test that needs one sets a fixture value.
for (const key of ['OPENAI_API_KEY', 'TYPESAFE_API_KEY', 'ANTHROPIC_API_KEY']) delete process.env[key];
