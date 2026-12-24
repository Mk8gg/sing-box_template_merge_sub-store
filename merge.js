const { name, type = "0", rules: rules_file } = $arguments;

// 1. 读取模板
let config = JSON.parse($files[0]);

// 2. 先追加自定义规则（如果传了 rules_file 且能成功读取）
if (rules_file) {
  try {
    let customRulesRaw = await produceArtifact({
      type: "file",
      name: rules_file,
    });
    if (customRulesRaw) {
      let customRules = JSON.parse(customRulesRaw);
      if (Array.isArray(customRules) && customRules.length > 0) {
        const existingRulesStr = new Set(config.route.rules.map(r => JSON.stringify(r)));
        customRules = customRules.filter(r => !existingRulesStr.has(JSON.stringify(r)));
        // 找到 clash_mode === "global" 规则索引（不判断 outbound）
        let idx = config.route.rules.findIndex(r => r.clash_mode === "global");
        if (idx !== -1) {
          config.route.rules.splice(idx + 1, 0, ...customRules);
        } else {
          // 回退：优先插在包含 action: "resolve" 的规则之前，若也没有则插在末尾
          let resolveIdx = config.route.rules.findIndex(r => r.action === "resolve");
          if (resolveIdx !== -1) {
            config.route.rules.splice(resolveIdx, 0, ...customRules);
          } else {
            config.route.rules.push(...customRules);
          }
        }
      }
    } else {
      // 文件没找到或为空，什么都不做，安静跳过
    }
  } catch (e) {
    console.error(`[merge.js] 读取或解析自定义规则文件 "${rules_file}" 失败:`, e);
  }
}

// 3. 拉取订阅或合集节点
let proxies = await produceArtifact({
  name,
  type: /^1$|col/i.test(type) ? "collection" : "subscription",
  platform: "sing-box",
  produceType: "internal",
});

// 4. 使用 Set 去重已有节点/分组 tag，冲突时打印警告日志
const existingTags = new Set(config.outbounds.map(o => o.tag));
proxies = proxies.filter(p => {
  if (existingTags.has(p.tag)) {
    console.warn(`[merge.js] 节点 tag "${p.tag}" 与已有分组或出站冲突，已跳过`);
    return false;
  }
  existingTags.add(p.tag);
  return true;
});

// 5. 添加新节点到 outbounds
config.outbounds.push(...proxies);

// 6. 准备 tag 列表（Relay 仅追加不含 detour 的真实代理节点，排除非节点类型）
const NON_NODE_TYPES = new Set(["selector", "urltest", "direct", "block", "dns"]);
const allTags = proxies.map(p => p.tag);
const terminalTags = proxies
  .filter(p => !p.detour && !NON_NODE_TYPES.has(p.type))
  .map(p => p.tag);

// 7. 遍历分组追加节点，跳过 Direct-Out、Block、Reject 等非代理选择组或包含 exclude_outbounds 的分组
const EXCLUDED_GROUPS = new Set(["Direct-Out", "🎯 Direct-Out", "Block", "Reject"]);
config.outbounds.forEach(group => {
  if (
    !Array.isArray(group.outbounds) ||
    EXCLUDED_GROUPS.has(group.tag) ||
    Boolean(group.exclude_outbounds)
  ) {
    return;
  }

  if (group.tag === "Relay" || group.tag === "🔗 Relay") {
    group.outbounds.push(...terminalTags);
  } else {
    group.outbounds.push(...allTags);
  }
});

// 8. 分组内去重
config.outbounds.forEach(group => {
  if (Array.isArray(group.outbounds)) {
    group.outbounds = [...new Set(group.outbounds)];
  }
});

// 9. 输出最终配置
$content = JSON.stringify(config, null, 2);
