const payload = JSON.parse(await new Promise((resolve) => {
  let input = '';
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => resolve(input));
}));
process.stdout.write(JSON.stringify({ tool: payload.tool_name }));
