mod chain;

use self::chain::load_chain_item;
use crate::config::dns::{DnsOverrideState, dns_override_source};
use crate::core::handle::Handle;
use crate::core::notify::NoticeStatus;
use crate::utils::dirs;
use crate::{
    config::{AppRoutingRule, Config, IProfiles, IVerge, PrfItem, profiles::current_mapping},
    constants,
    utils::tmpl,
};
use anyhow::{Context as _, Result};
use clash_verge_config_render::{
    ChainItem, ChainType, RenderProfile, RenderSettings, RenderedConfig, ResultLog, SeqMap, render,
};
use parking_lot::Mutex;
use serde_yaml_ng::{Mapping, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tokio::fs;
use tristr::alias::String;

struct ConfigValues {
    render: RenderSettings,
    enable_dns_settings: bool,
    dns_override_confirmation: Option<String>,
    app_routing: Vec<AppRoutingRule>,
}

fn default_profile() -> RenderProfile {
    RenderProfile {
        config: Default::default(),
        profile_name: Default::default(),
        merge_item: Arc::new(ChainItem {
            uid: "".into(),
            data: ChainType::Merge(Mapping::new()),
        }),
        script_item: Arc::new(ChainItem {
            uid: "".into(),
            data: ChainType::Script(tmpl::ITEM_SCRIPT.into()),
        }),
        rules_item: Arc::new(ChainItem {
            uid: "".into(),
            data: ChainType::Rules(SeqMap::default()),
        }),
        proxies_item: Arc::new(ChainItem {
            uid: "".into(),
            data: ChainType::Proxies(SeqMap::default()),
        }),
        groups_item: Arc::new(ChainItem {
            uid: "".into(),
            data: ChainType::Groups(SeqMap::default()),
        }),
        global_merge: Arc::new(ChainItem {
            uid: "Merge".into(),
            data: ChainType::Merge(Mapping::new()),
        }),
        global_script: Arc::new(ChainItem {
            uid: "Script".into(),
            data: ChainType::Script(tmpl::ITEM_SCRIPT.into()),
        }),
    }
}

async fn chain_item_or_default(
    item: Option<&PrfItem>,
    default_item: impl FnOnce() -> Arc<ChainItem>,
) -> Arc<ChainItem> {
    if let Some(item) = item {
        load_chain_item(item).await.unwrap_or_else(default_item)
    } else {
        default_item()
    }
}

async fn get_config_values(profile_uid: &str) -> ConfigValues {
    let clash = Config::clash().await;
    let clash_arc = clash.latest_arc();
    let clash_config = clash_arc.0.clone();
    drop(clash_arc);
    drop(clash);

    let verge = Config::verge().await;

    let verge_arc = verge.latest_arc();
    let IVerge {
        ref enable_tun_mode,
        ref enable_builtin_enhanced,
        ref verge_socks_enabled,
        ref verge_http_enabled,
        ref enable_external_controller,
        ref app_routing,
        ..
    } = **verge_arc;
    let enable_external_controller = enable_external_controller.unwrap_or(false);
    let app_routing = app_routing.clone().unwrap_or_default();
    let dns_settings = verge_arc.dns_settings_for(profile_uid);
    let dns_override_confirmation = dns_settings.confirmation;

    let (enable_tun, enable_builtin, socks_enabled, http_enabled, enable_dns_settings) = (
        enable_tun_mode.unwrap_or(false),
        enable_builtin_enhanced.unwrap_or(true),
        verge_socks_enabled.unwrap_or(false),
        verge_http_enabled.unwrap_or(false),
        dns_settings.enabled,
    );

    #[cfg(not(target_os = "windows"))]
    let redir_enabled = verge_arc.verge_redir_enabled.unwrap_or(false);

    #[cfg(target_os = "linux")]
    let tproxy_enabled = verge_arc.verge_tproxy_enabled.unwrap_or(false);

    drop(verge_arc);
    drop(verge);

    ConfigValues {
        render: RenderSettings {
            clash_config,
            enable_tun,
            enable_builtin,
            socks_enabled,
            http_enabled,
            enable_external_controller,
            #[cfg(not(target_os = "windows"))]
            redir_enabled,
            #[cfg(target_os = "linux")]
            tproxy_enabled,
        },
        enable_dns_settings,
        dns_override_confirmation,
        app_routing,
    }
}

#[allow(clippy::cognitive_complexity)]
async fn collect_profile_items(profiles: &IProfiles) -> Result<RenderProfile> {
    let current_profile_uid = match profiles.current.clone() {
        Some(uid) => uid,
        None => return Ok(default_profile()),
    };

    let current = current_mapping(profiles)
        .await
        .with_context(|| format!("failed to read current profile \"{current_profile_uid}\""))?;

    let current_item = match profiles.get_item(&current_profile_uid) {
        Ok(item) => item,
        Err(err) => {
            return Err(err).with_context(|| format!("failed to get current profile \"{current_profile_uid}\""));
        }
    };

    let merge_uid = current_item.current_merge().cloned().unwrap_or_else(|| "Merge".into());
    let script_uid = current_item
        .current_script()
        .cloned()
        .unwrap_or_else(|| "Script".into());
    let rules_uid = current_item.current_rules().cloned().unwrap_or_else(|| "Rules".into());
    let proxies_uid = current_item
        .current_proxies()
        .cloned()
        .unwrap_or_else(|| "Proxies".into());
    let groups_uid = current_item
        .current_groups()
        .cloned()
        .unwrap_or_else(|| "Groups".into());

    let name = current_item.name.clone().unwrap_or_default();

    let RenderProfile {
        merge_item: default_merge,
        script_item: default_script,
        rules_item: default_rules,
        proxies_item: default_proxies,
        groups_item: default_groups,
        global_merge: default_global_merge,
        global_script: default_global_script,
        ..
    } = default_profile();

    let (merge_item, script_item, rules_item, proxies_item, groups_item, global_merge, global_script) = tokio::join!(
        chain_item_or_default(profiles.get_item(&merge_uid).ok(), || default_merge,),
        chain_item_or_default(profiles.get_item(&script_uid).ok(), || default_script,),
        chain_item_or_default(profiles.get_item(&rules_uid).ok(), || default_rules,),
        chain_item_or_default(profiles.get_item(&proxies_uid).ok(), || default_proxies,),
        chain_item_or_default(profiles.get_item(&groups_uid).ok(), || default_groups,),
        chain_item_or_default(profiles.get_item("Merge").ok(), || default_global_merge,),
        chain_item_or_default(profiles.get_item("Script").ok(), || default_global_script,),
    );

    Ok(RenderProfile {
        config: current,
        merge_item,
        script_item,
        rules_item,
        proxies_item,
        groups_item,
        global_merge,
        global_script,
        profile_name: name,
    })
}

struct DiscardedKeysNotice {
    pending: Option<String>,
    last: Vec<String>,
}

static DISCARDED_KEYS_NOTICE: Mutex<DiscardedKeysNotice> = Mutex::new(DiscardedKeysNotice {
    pending: None,
    last: Vec::new(),
});

pub(crate) fn take_discarded_keys_notice() -> Option<String> {
    DISCARDED_KEYS_NOTICE.lock().pending.take()
}

/// One notice per distinct set, so regenerations with unchanged extensions stay quiet.
fn notify_discarded_keys(keys: Vec<String>) {
    let mut notice = DISCARDED_KEYS_NOTICE.lock();
    if notice.last == keys {
        return;
    }
    let should_notify = !keys.is_empty();
    if should_notify {
        notice.pending = Some(keys.join(", ").into());
    }
    notice.last = keys;
    drop(notice);

    if should_notify {
        Handle::notice(NoticeStatus::EnhanceDiscardedKeys, "");
    }
}

async fn read_dns_settings(enabled: bool) -> Option<Mapping> {
    if !enabled {
        return None;
    }

    let dns_path = dirs::app_home_dir().ok()?.join(constants::files::DNS_CONFIG);
    if !dns_path.exists() {
        return None;
    }
    let yaml = fs::read_to_string(&dns_path).await.ok()?;
    serde_yaml_ng::from_str(&yaml).ok()
}

fn escape_regex_meta(input: &str) -> std::string::String {
    let mut escaped = std::string::String::with_capacity(input.len() + 8);
    for ch in input.chars() {
        if matches!(
            ch,
            '\\' | '.' | '+' | '*' | '?' | '(' | ')' | '|' | '[' | ']' | '{' | '}' | '^' | '$'
        ) {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    escaped
}

#[cfg(target_os = "windows")]
fn normalize_app_routing_path(raw: &str) -> std::string::String {
    let trimmed = raw.trim();
    let unquoted = trimmed
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .map_or(trimmed, str::trim);

    let bytes = unquoted.as_bytes();
    let is_win_drive =
        bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'\\' | b'/');
    let is_win_extended_or_unc = unquoted.starts_with(r"\\") || unquoted.starts_with("//");

    if !is_win_drive && !is_win_extended_or_unc {
        return trimmed.to_owned();
    }

    let normalized = unquoted.replace('/', r"\");
    if normalized
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(r"\\?\UNC\"))
    {
        format!(r"\\{}", &normalized[8..])
    } else if let Some(rest) = normalized.strip_prefix(r"\\?\") {
        rest.to_owned()
    } else {
        normalized
    }
}

fn apply_app_routing(mut config: Mapping, app_routing: &[AppRoutingRule]) -> Mapping {
    let mut generated: Vec<Value> = Vec::new();
    for rule in app_routing {
        if !rule.enabled {
            continue;
        }
        #[cfg(target_os = "windows")]
        let windows_path = normalize_app_routing_path(&rule.path);
        #[cfg(target_os = "windows")]
        let path = windows_path.as_str();
        #[cfg(not(target_os = "windows"))]
        let path = rule.path.trim();
        let policy = rule.policy.trim();
        if path.is_empty()
            || policy.is_empty()
            || path.contains([',', '\n', '\r'])
            || policy.contains([',', '\n', '\r'])
        {
            continue;
        }

        let rule_str = if path.ends_with(".app") {
            let escaped = escape_regex_meta(path);
            format!("PROCESS-PATH-REGEX,^{escaped}/Contents/,{policy}")
        } else {
            format!("PROCESS-PATH,{path},{policy}")
        };
        generated.push(Value::String(rule_str));
    }

    if generated.is_empty() {
        return config;
    }

    let rules_key = Value::from("rules");
    match config.get_mut(&rules_key) {
        Some(Value::Sequence(existing)) => {
            generated.append(existing);
            *existing = generated;
        }
        _ => {
            config.insert(rules_key, Value::Sequence(generated));
        }
    }

    let mode_key = Value::from("find-process-mode");
    let needs_strict = match config.get(&mode_key).and_then(|v| v.as_str()) {
        None => true,
        Some(mode) => mode.eq_ignore_ascii_case("off"),
    };
    if needs_strict {
        config.insert(mode_key, Value::from("strict"));
    }

    config
}

/// Returns the enhanced profile, its original keys, script logs, and DNS override decision.
pub async fn render_runtime_config(
    profiles: &IProfiles,
) -> Result<(Mapping, HashSet<String>, HashMap<String, ResultLog>, DnsOverrideState)> {
    let profile_uid = profiles.current.as_deref().unwrap_or_default();
    let settings = get_config_values(profile_uid).await;
    let profile = collect_profile_items(profiles).await?;
    let dns_override = DnsOverrideState::new(
        profile_uid,
        dns_override_source(profile_uid, &profile.config)?,
        settings.enable_dns_settings,
        settings.dns_override_confirmation,
    );
    let dns_config = read_dns_settings(dns_override.enabled).await;
    let RenderedConfig {
        config,
        exists_keys,
        logs,
        discarded_keys,
    } = render(
        profile,
        settings.render,
        dns_config,
        clash_verge_profile_script::execute,
    )
    .await;
    notify_discarded_keys(discarded_keys);

    let config = apply_app_routing(config, &settings.app_routing);
    Ok((config, exists_keys, logs, dns_override))
}
