const { name, type = "0", rules: rules_file, auto_exclude, secret } = $arguments;

// 按键名稳定序列化，避免因 JSON 键顺序不同导致去重失效
function canonicalStringify(value) {
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalStringify).join(",") + "]";
  }
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return "{" + keys.map(k => JSON.stringify(k) + ":" + canonicalStringify(value[k])).join(",") + "}";
  }
  return JSON.stringify(value);
}

// 1. 读取模板
let config = JSON.parse($files[0]);

// 可选：通过参数注入 clash_api.secret
if (secret !== undefined && secret !== "" && config.experimental && config.experimental.clash_api) {
  config.experimental.clash_api.secret = String(secret);
}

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
        const existingRulesStr = new Set(config.route.rules.map(canonicalStringify));
        customRules = customRules.filter(r => !existingRulesStr.has(canonicalStringify(r)));
        // 优先插在 ip_is_private 规则之后，防止宽泛的自定义规则误劫持内网直连
        let privateIdx = config.route.rules.findIndex(r => r.ip_is_private === true);
        let globalIdx = config.route.rules.findIndex(r => r.clash_mode === "global");
        if (privateIdx !== -1) {
          config.route.rules.splice(privateIdx + 1, 0, ...customRules);
        } else if (globalIdx !== -1) {
          config.route.rules.splice(globalIdx + 1, 0, ...customRules);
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

if (!Array.isArray(proxies) || proxies.length === 0) {
  console.warn(`[merge.js] 订阅/合集 "${name}" 未返回任何节点，请检查 Sub-Store 配置`);
  proxies = [];
}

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
const NON_NODE_TYPES = new Set(["selector", "urltest", "direct", "block", "dns", "bridge"]);
const allTags = proxies.map(p => p.tag);
const terminalTags = proxies
  .filter(p => !p.detour && !NON_NODE_TYPES.has(p.type))
  .map(p => p.tag);

// 可选：通过 auto_exclude 正则过滤不希望加入 urltest 自动测速组的节点
let autoExcludeRegex = null;
if (auto_exclude) {
  try {
    autoExcludeRegex = new RegExp(auto_exclude, "i");
  } catch (e) {
    console.error(`[merge.js] 无效的 auto_exclude 正则 "${auto_exclude}":`, e);
  }
}
const autoTags = autoExcludeRegex ? allTags.filter(tag => !autoExcludeRegex.test(tag)) : allTags;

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
  } else if (group.type === "urltest") {
    group.outbounds.push(...autoTags);
  } else {
    group.outbounds.push(...allTags);
  }
});

// 8. 分组内去重，并防止 urltest 组因空节点/全被排除导致 sing-box 启动报错
const directFallback = config.outbounds.find(o => o.type === "direct")?.tag;
config.outbounds.forEach(group => {
  if (Array.isArray(group.outbounds)) {
    group.outbounds = [...new Set(group.outbounds)];
    if (group.type === "urltest" && group.outbounds.length === 0) {
      if (allTags.length > 0) {
        console.warn(`[merge.js] 自动测速组 "${group.tag}" 过滤后为空，已回退为全部节点`);
        group.outbounds = [...allTags];
      } else if (directFallback) {
        console.warn(`[merge.js] 自动测速组 "${group.tag}" 无可用节点，已兜底为 "${directFallback}"`);
        group.outbounds = [directFallback];
      }
    }
  }
});

// 9. 输出最终配置
$content = JSON.stringify(config, null, 2);
