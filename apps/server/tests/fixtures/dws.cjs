#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

// A local CLI fixture: no DingTalk credentials or organization data are used.
const args = process.argv.slice(2);
const directory = process.env.ORG_RADAR_TEST_DWS_DIR;
const operation = args[2];
const flag = (name) => path.join(directory, name);

async function main() {
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(flag(`${operation}.allow`))) {
    if (Date.now() > deadline) throw new Error(`Fixture timed out: ${operation}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  if (operation === 'list-children') {
    const root = args[args.indexOf('--dept') + 1] === '1';
    return { success: true, result: root ? [{ deptId: '2', deptName: '测试部门' }] : [] };
  }
  if (operation === 'list-members') {
    return { success: true, deptUserList: [{ userInfo: { userId: 'test-user' } }] };
  }
  if (operation === 'get') {
    if (fs.existsSync(flag('fail'))) return { success: false, result: [] };
    return {
      success: true,
      result: [{ userId: 'test-user', name: '测试成员', depts: [{ deptId: '2', deptName: '测试部门' }] }],
    };
  }
  throw new Error(`Unexpected fixture operation: ${operation}`);
}

main().then((result) => console.log(JSON.stringify(result))).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
