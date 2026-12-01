import io

BAK = r'C:\Users\liang\WorkBuddy\2026-11-10-09-48-23\vpn-git-split-backup'
p = 'tests/rules.test.mjs'
s = io.open(p, encoding='utf-8').read()
bak = io.open(BAK + r'\rules.test.mjs', encoding='utf-8').read()

# 1) 旧用例（断言 GEOSITE 被跳过）→ 1.8.0 新用例（只有 PROCESS-NAME 被跳过）
old = """t('Xray 的 PROCESS-NAME / GEOSITE 进 skipped 并附具体原因', () => {
  const cfg = R.cloneRoutingConfig({ rules: [
    R.createRule({ kind: 'PROCESS-NAME', payload: 'chrome.exe', action: 'DIRECT' }),
    R.createRule({ kind: 'GEOSITE', payload: 'cn', action: 'DIRECT' }),
    R.createRule({ kind: 'MATCH', action: 'PROXY' }),
  ] });
  const b = R.buildRoutingForKernel(cfg, 'xray', vless.name);
  assert.equal(b.skipped.length, 2);
  assert.equal(b.issues.filter(i => i.code === 'KERNEL_LIMIT').length, 2);
  assert.match(b.issues[0].message, /geosite.dat|进程名/);
});"""
bstart = bak.index("t('Xray 的 PROCESS-NAME 进 skipped 并附具体原因")
bend = bak.index("t('sing-box 的 SRC-PORT 被明确拒绝'", bstart)
new = bak[bstart:bend]
assert s.count(old) == 1, 'old test case'
s = s.replace(old, new)

# 2) 追加 xray geo 测试组（备份里 "Xray geo 全量直连" 整段），插到 "不支持规则绝不静默丢失" 之前
start_b = bak.index("console.log('\\n── Xray geo 全量直连")
end_b = bak.index("console.log('\\n── 不支持规则绝不静默丢失", start_b)
geo_tests = bak[start_b:end_b]
anchor = "console.log('\\n── 不支持规则绝不静默丢失"
assert s.count(anchor) == 1, 'insert anchor'
s = s.replace(anchor, geo_tests + anchor)

io.open(p, 'w', encoding='utf-8', newline='').write(s)
print('rules.test.mjs v1.8.0 状态 OK')
