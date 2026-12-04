// The environment file of an install (apps/<product>/deploy/<environment>.env of atex-products/mytype)

/** KEY=VALUE lines of the environment file, which holds no secret; blank lines and `#` comments are skipped. */
export const parseEnvFile = (text) =>
  Object.fromEntries(
    text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#') && line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')).trim(), line.slice(line.indexOf('=') + 1).trim()])
  )
