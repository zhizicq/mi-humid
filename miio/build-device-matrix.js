#!/usr/bin/env node
'use strict';
/**
 * build-device-matrix.js — 从 tokens.json + MIoT spec 生成设备可控制项矩阵
 * 输出: miio/device-control-matrix.json （供网页面板读）
 * 只读离线生成：不发任何设备请求，不打印 token。
 */
const fs = require('node:fs');
const path = require('node:path');

const BASE = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'device-control-matrix.json');

const SPEC = {
  'xiaomi.aircondition.c17': path.join(BASE, 'humidifier', 'spec-raw-ac-c17-v3.json'),
  'cuco.plug.v3': path.join(__dirname, 'raw', 'miot-spec-plug.json'),
  'xiaomi.plug.04': path.join(BASE, 'humidifier', 'spec-raw-plug04.json'),
  'szxzh.humidifier.js03': path.join(BASE, 'humidifier', 'spec-raw-instance-js03.json'),
  'lumi.gateway.mgl03': path.join(BASE, 'humidifier', 'spec-raw-gw-mgl03.json'),
  'miaomiaoce.sensor_ht.t2': path.join(__dirname, 'raw', 'miot-spec-sensorht.json'),
  'xiaomi.tv.eaffh1': path.join(BASE, 'humidifier', 'spec-raw-tv-eaffh1.json'),
  'xiaomi.vacuum.c103': path.join(BASE, 'humidifier', 'spec-raw-vacuum-c103.json'),
  'hmpace.watch.v7nfc': path.join(BASE, 'humidifier', 'spec-raw-watch-v7nfc.json'),
};

const ZH = {
  'Off': '关', 'On': '开', 'Auto': '自动', 'Cool': '制冷', 'Dry': '除湿', 'Fan': '送风', 'Heat': '制热',
  'Level0': '0档', 'Level1': '1档', 'Level2': '2档', 'Level3': '3档', 'Level4': '4档', 'Level5': '5档', 'Level6': '6档', 'Level7': '7档', 'Level8': '8档', 'Level9': '9档',
  'Lever0': '0档', 'Lever1': '1档', 'Lever2': '2档', 'Lever3': '3档', 'Lever4': '4档', 'Lever5': '5档', 'Lever6': '6档', 'Lever7': '7档', 'Lever8': '8档', 'Lever9': '9档',
  'Silent': '安静', 'Basic': '标准', 'Strong': '强力', 'Full Speed': '最大', 'Standard': '标准', 'Medium': '中', 'High': '高', 'Low': '低', 'Turbo': '强力', 'Hig': '高',
  'Sweep': '仅扫地', 'Sweep And Mop': '扫拖', 'Mop': '仅拖地', 'Sweep Then Mop': '先扫后拖',
  'Global': '全局', 'Edge': '沿边', 'Area': '划区', 'Point': '定点', 'Remote': '遥控', 'Explore': '探索', 'Room': '房间', 'Floor': '楼层',
  'No Faults': '无故障', 'Over Temperature': '过温', 'Overload': '过载', 'No Fault': '无故障',
  'Close': '关', 'Open': '开', 'Disable': '禁用', 'Enable': '启用', 'Enabled': '启用', 'Disabled': '禁用',
  'Default': '默认', 'Low1': '1档',
  'L1': '1档', 'L2': '2档', 'L3': '3档', 'L4': '4档',
  'Not Charging': '未充电', 'Charging': '充电中', 'Full Charged': '已充满',
  'Temperature': '温度', 'Relative Humidity': '相对湿度', 'Battery Level': '电量', 'Mid': '中',
  'Device Manufacturer': '厂商', 'Device Model': '型号', 'Device Serial Number': '序列号', 'Current Firmware Version': '固件版本',
  'Device ID': '设备ID', 'Serial Number': 'SN码', 'Switch Status': '开关状态', 'Device Fault': '故障',
};
const UNIT_ZH = { celsius: '℃', percentage: '%', minutes: '分钟', seconds: '秒', watt: 'W', kWh: 'kWh', lux: 'lx', 'mg/m3': 'mg/m³' };
const TYPE_ZH = { bool: 'bool', uint8: 'number', uint16: 'number', uint32: 'number', int16: 'number', int32: 'number', int64: 'number', float: 'number', string: 'string' };

const OVERRIDES = {
  'xiaomi.aircondition.c17': { '2.1':'开关','2.2':'模式','2.4':'目标温度','2.14':'目标湿度','3.2':'风速档位','3.3':'左右摆风','3.4':'上下摆风','4.7':'室内温度','4.9':'室内湿度','6.1':'指示灯','6.2':'指示灯亮度','8.1':'耗电量','14.1':'新风开关','14.5':'新风档位','15.1':'滤芯寿命' },
  'xiaomi.plug.04': { '2.1':'开关','2.2':'默认上电状态','2.3':'设备故障','5.1':'周期定时开关','5.2':'周期定时数据','7.1':'物理控制锁','8.1':'倒计时开关','8.2':'倒计时时长','8.4':'延时开启','8.5':'延时开时长','8.6':'延时关','8.7':'延时关时长','8.8':'延时开剩余时间','8.9':'延时关剩余时间','9.4':'功率上限阈值','10.1':'过度用电提醒开关','10.2':'日过度用电阈值','10.3':'月过度用电阈值','11.1':'累计耗电量','11.2':'实时功率','11.3':'耗电累加方式','13.1':'指示灯','3.1':'勿扰模式','3.2':'勿扰开始时间','3.3':'勿扰结束时间','4.3':'保护时长','4.4':'保护功率阈值','4.5':'保护开始时间','4.6':'保护结束时间','4.7':'保护时段开关','4.8':'保护有效期开关' },
  'cuco.plug.v3': { '2.1':'开关','2.2':'默认上电状态','2.3':'设备故障','7.1':'物理控制锁','8.1':'倒计时开关','8.2':'倒计时时长','8.3':'倒计时剩余时间','9.1':'功率上限开关','9.2':'功率上限阈值','10.1':'过度用电提醒开关','10.2':'日过度用电阈值','10.3':'月过度用电阈值','11.1':'累计耗电量','11.2':'实时功率','12.1':'开关次数','12.2':'插座温度','13.1':'指示灯','3.2':'勿扰模式','3.3':'勿扰开始时间','3.4':'勿扰结束时间','4.1':'充电保护','4.2':'保护功率','4.3':'保护时长','5.1':'周期定时开关','5.2':'周期定时数据' },
  'szxzh.humidifier.js03': { '4.1':'工作模式（档位）','4.2':'喷雾大小','4.3':'目标湿度','4.4':'氛围灯','4.5':'定时工作','4.6':'重复','4.7':'标准时间（对时）','4.8':'电量','4.9':'充电状态','4.10':'显示/过湿保护' },
  'miaomiaoce.sensor_ht.t2': { '2.1':'温度','2.2':'相对湿度','3.1':'电量' },
  'lumi.gateway.mgl03': { '6.6':'指示灯（RGB）','7.1':'防误删开关' },
  'xiaomi.tv.eaffh1': { '2.1':'输入信源','4.1':'音量','4.2':'静音','9.1':'勿扰','9.2':'勿扰时段' },
  'xiaomi.vacuum.c103': { '2.4':'清扫模式','2.11':'吸力','7.5':'吸力大小','7.6':'水量大小' },
};
const UNIT_FIX = { 'cuco.plug.v3|11.1': { unit: 'kWh', scale: 0.01 } };
function zhText(s) {
  if (!s) return s;
  let out = String(s);
  // 仅整段命中时替换
  if (ZH[out]) return ZH[out];
  out = out.replace(/\b(Level[0-7]|Lever[0-9]|Silent|Strong|Standard|Medium|High|Low|Turbo|Full Speed|Global|Edge|Area|Point|Remote|Explore|Room|Floor|Sweep Then Mop|Sweep And Mop|Sweep|Mop|No Faults|Over Temperature|Overload|Cool|Dry|Fan|Heat|Off|On|Auto|Close|Open|Enable|Disable|Enabled|Disabled|Default)\b/g, (m) => ZH[m] || m);
  return out;
}

function pickLabel(p) {
  let t = p.comment || p.description || '';
  return zhText(t).replace(/\s+/g, ' ').trim();
}

function slug(t) {
  const base = String(t || '').split(':').slice(-2).join('-');
  return (t || '').split(':')[3] || base;
}

function mapProp(s, p, did) {
  const rawType = (p.type || '').split(':');
  let typeKind = TYPE_ZH[p.format] || 'number';
  if (p['value-list'] && p['value-list'].length) typeKind = 'enum';
  const access = p.access || [];
  const gatt = p['gatt-access'] || [];
  const writable = access.includes('write') || gatt.includes('write');
  const readable = access.includes('read') || access.includes('notify') || gatt.includes('read') || gatt.includes('notify');
  const out = {
    siid: s.iid,
    piid: p.iid,
    id: `${s.iid}.${p.iid}`,
    key: rawType[3] || p.iid,
    label: (OVERRIDES[s.__model] && OVERRIDES[s.__model][`${s.iid}.${p.iid}`]) || pickLabel(p),
    type: typeKind,
    format: p.format || rawType[3] || null,
  };
  if (p['value-list'] && p['value-list'].length) {
    out.values = p['value-list'].map((v) => ({ value: v.value, label: zhText(v.comment || v.description || String(v.value)) }));
  }
  if (p['value-range']) {
    out.range = { min: p['value-range'][0], max: p['value-range'][1], step: p['value-range'][2] };
  }
  if (p.unit && p.unit !== 'none') out.unit = UNIT_ZH[p.unit] || p.unit;
  { const f = UNIT_FIX[`${s.__model}|${s.iid}.${p.iid}`]; if (f) { if (f.unit) out.unit = f.unit; if (f.scale) out.scale = f.scale; } }
  if (access.length) out.access = access.slice();
  if (gatt.length) out.gattAccess = gatt.slice();
  out.readable = readable;
  if (writable) {
    // 示例值
    let sample = null;
    if (p['value-list'] && p['value-list'].length) sample = p['value-list'][0].value;
    else if (p['value-range']) sample = p['value-range'][0];
    else if (typeKind === 'bool') sample = true;
    else if (typeKind === 'string') sample = '';
    else sample = 0;
    out.setExample = { did, siid: s.iid, piid: p.iid, value: sample };
  }
  return { out, writable, readable, gatt };
}

function mapAction(s, a) {
  const raw = (a.type || '').split(':');
  return {
    siid: s.iid,
    aiid: a.iid,
    id: `${s.iid}.${a.iid}`,
    key: raw[3] || a.iid,
    label: zhText(a.comment || a.description || ''),
    description: a.description || '',
    in: Array.isArray(a.in) ? a.in.filter((x) => x != null) : [],
  };
}

// ===== 每设备的人工评估（基于已有实测记录） =====
const CONTROL = {
  '407152163': {
    link: 'wifi',
    path: 'local-miio',
    canRead: true,
    canWrite: true,
    tested: '本地 miIO 实测：miIO.info ✅、get_properties 读 4.7 温度 / 4.9 湿度 / 2.1 开关 / 2.2 模式 / 2.4 目标温度 / 2.14 目标湿度 ✅；写 set_properties 未实测',
    onlineNote: '云端 isOnline=true；本地 192.168.3.3:54321 hello 应答',
    recommended: ['2.1', '2.2', '2.4', '3.2', '4.9', '4.7', '2.14', '14.1', '14.5', '3.3', '3.4', '2.11', '2.7', '2.15', '2.16', '2.9', '2.10', '6.1', '6.2', '15.1', '8.1', '1.4'],
    displayNote: '核心：开关 / 模式 / 目标温度 16–31℃ / 风速 / 当前温度 4.7 / 当前湿度 4.9 / 目标湿度 2.14 / 新风开关 14.1 / 摆风 / 睡眠 / ECO',
    notes: '数据源：spec-raw-ac-c17-v3.json（v3）与 spec-raw-ac-c17-v1/v2 一致。spec 里无任何 action。siid 11 是 iot-linkage（读外部温湿度计等，只读 11.1/11.10). 10.7/10.8 是 write-only 标志位（不建议面板暴露）。',
  },
  '697088065': {
    link: 'wifi',
    path: 'local-miio',
    canRead: true,
    canWrite: true,
    tested: '本地 miIO 实测：hello ✅、get_properties 读 2.1 on / 11.1 耗电 / 11.2 功率 / 12.2 插座温度 ✅；写 set_properties 未实测',
    onlineNote: '云端 isOnline=true；本地 192.168.3.23:54321 hello 应答',
    recommended: ['2.1', '11.1', '11.2', '12.2', '13.1', '7.1', '10.1', '9.1', '8.1'],
    displayNote: '核心：开关 2.1(bool) / 功率 11.2(W) / 累计耗电 11.1(0.01kWh) / 插座温度 12.2(℃) / 指示灯 13.1',
    notes: 'spec: cuco-v3:1（本地 miot-spec-plug.json）。2.1 为 bool on；另有 action 2.1 Toggle。11.1 单位是 0.01kWh（要 /100），11.2 单位 W。',
  },
  '2278517622': {
    link: 'wifi',
    path: 'local-miio',
    canRead: true,
    canWrite: true,
    tested: '本地 miIO 实测：hello ✅、miIO.info（fw 1.0.5_0038 / hw BL616-BL2）✅、get_properties 读 2.1 on / 2.2 / 2.3 / 11.1 / 11.2 ✅；写 set_properties 未实测',
    onlineNote: '云端 isOnline=true；本地 192.168.3.35:54321 hello 应答',
    recommended: ['2.1', '2.2', '11.1', '11.2', '2.3', '13.1', '7.1'],
    displayNote: '核心：开关 2.1(bool, 当前 true) / 实时功率 11.2(W) / 累计耗电 11.1(kWh×0.01) / 故障 2.3 / 指示灯 13.1',
    notes: 'spec URN 必须带后缀 :0000D032。新插座4 多了 action 2.1 Toggle；另有 4.x 充电保护、5.x 周期定时、8.x 快速倒计时、9.x/10.x 阈值。10.x 的 unit 在 spec 里写 minutes 是错的（语义为 kWh/阈值，建议不显示 unit）。',
  },
  'blt.3.1r39hls54co03': {
    link: 'ble',
    path: 'ble-gateway',
    canRead: true,
    canWrite: true,
    tested: '经网关 btproxy(ESPHome:6053) + mijia_ble_secure 19 步握手：实测写 4.1 workmode 3→2 成功 ✅；4.2/4.4/4.10 等见 spec（gatt-write）未逐个实测',
    onlineNote: '云端 isOnline=false（BLE 设备云端无网关上报）；我们以 BLE 广播/连接正常为在线判据（用户要求：广播正常就在线）',
    recommended: ['4.1', '4.2', '4.4', '4.3', '4.10', '4.5', '4.6', '4.8', '4.9'],
    displayNote: '核心：档位 4.1 workmode(0–5) / 喷雾大小 4.2 level(1–100%) / 氛围灯 4.4 / 目标湿度 4.3 / 显示+过湿保护 4.10 / 电量 4.8 / 充电状态 4.9',
    notes: 'BLE 专有设备，spec 的 access 为空数组，真实权限在 gatt-access：4.1/4.2/4.3/4.4/4.5/4.6/4.10 = read+write+notify，4.7 unixtime = write-only（对时用，必须作为会话第一写），4.8/4.9 = notify-only。无 action。4.1 值：0=关,1=L1,2=L2,3=L3,4=L4,5=On。',
  },
  'blt.3.1obj8cvf50000': {
    link: 'ble',
    path: 'ble-gateway-readonly',
    canRead: true,
    canWrite: false,
    tested: '经网关 btproxy 订阅 BLE 广播 + MiBeacon v5 解密实测拿到温度/湿度 ✅；无可写属性',
    onlineNote: '云端 isOnline=true；本地经 BLE 广播读取',
    recommended: ['2.1', '2.2', '3.1'],
    displayNote: '只读：温度 2.1(℃) / 湿度 2.2(%) / 电量 3.1(%)',
    notes: 'BLE-only 温湿度计，无 writable、无 action。',
  },
  '332614408': {
    link: 'wifi',
    path: 'local-miio',
    canRead: true,
    canWrite: true,
    tested: '本地 miIO 实测：hello ✅、miIO.info（fw 1.5.7_0001 / hw Linux）✅；get_prop -9999 / get_device_prop -5015；已开 telnet root + btproxy；spec 的 writable 未逐个实测',
    onlineNote: '云端 isOnline=true；本地 192.168.3.34:54321 hello 应答',
    recommended: ['6.6', '7.1'],
    displayNote: '仅展示：固件 / 型号 / IP / 连接；规范里可写的只有指示灯 6.6 / 防误删 7.1 / 警戒类 3.x（不建议面板暴露警戒类）',
    notes: '网关的 miIO 规范（lumi-mgl03:1）没有 ble-gateway/child 服务、无 action。面板不应把网关当普通插座控；其实际价值是承载 btproxy(:6053) 与 gateway3 telnet。',
  },
  '540900688': {
    link: 'wifi',
    path: 'local-miio',
    canRead: true,
    canWrite: true,
    tested: '本地 miIO：192.168.3.27:54321 hello 应答 did=540900688 ✅（本网段）；read/write 未实测（需 token）',
    onlineNote: '云端 isOnline=true；本地 .27 hello 应答',
    recommended: ['2.1', '4.1', '4.2', '9.1', 'a:2.1', 'a:3.1', 'a:3.2', 'a:7.1'],
    displayNote: '可写：音量 4.1(0–100) / 静音 4.2 / 输入源 2.1(HDMI/ATV…) / 睡眠 2.2 / 勿扰 9.1；action：关机 2.1 / 开机 6.1 / 播放 3.1 / 暂停 3.2 / 遥控键 7.x',
    notes: 'spec-raw-tv-eaffh1.json v3。TV 有 16 个遥控 action（7.1–7.17）和 6.1 Turn On；未实测控制。',
  },
  '1058968818': {
    link: 'wifi',
    path: 'cloud-only',
    canRead: true,
    canWrite: true,
    tested: '非本网段（localip 192.168.1.11），本地 miIO 扫描未发现；仅云端在线（本项目暂无云控制通道）',
    onlineNote: '云端 isOnline=true；localip 192.168.1.11（跨网段）',
    recommended: ['2.4', '2.11', '7.5', '7.6', 'a:2.1', 'a:2.2', 'a:3.1'],
    displayNote: '可写：清扫模式 2.4 / 吸力 2.11 / 水量 7.6；action：开始/暂停/回充/房间清扫等',
    notes: 'spec-raw-vacuum-c103.json v2（含 2.x 清扫、7.x 清扫参数、8.x 预约、9.x 划区、10.x 地图、12.x 勿扰）。本网段无法直连，要控必须云端或改网段。',
  },
  '1150142540': {
    link: 'wifi',
    path: 'none',
    canRead: false,
    canWrite: false,
    tested: '云端 isOnline=false；localip 192.168.0.100（不在本网段、离线）',
    onlineNote: '离线（云端 false，localip 192.168.0.100）',
    recommended: [],
    displayNote: '离线，无可用字段',
    notes: '同型号 c103 的第二台"云禧"，当前离线；无控制通道。',
  },
  'huami.39874/AAAAC12XT88467': {
    link: 'ble',
    path: 'none',
    canRead: false,
    canWrite: false,
    tested: 'BLE 设备、云端 isOnline=false；未接入网关广播采集；spec 只有 Device Info + Battery（Battery 0 属性）',
    onlineNote: '离线；BLE 广播未订阅',
    recommended: [],
    displayNote: '无可用控制项（spec 可显示项仅设备信息）',
    notes: 'spec-raw-watch-v7nfc.json 只有 1.1–1.5 只读设备信息 + siid5 Battery(0 props)；无 writable/action。',
  },
};

function build() {
  const tokens = JSON.parse(fs.readFileSync(path.join(__dirname, 'tokens.json'), 'utf8'));
  const devices = (tokens.devices || tokens);
  const out = {
    _generated: new Date().toISOString(),
    _description: '设备可控制项矩阵：从 tokens.json + MIoT spec 生成；只读，未发任何设备请求。',
    _schema: '{did,name,model,online,localip,link,control:{path,canRead,canWrite,tested,onlineNote},writable:[{siid,piid,id,key,label,type,values?,range?,unit?,access?,setExample}],readonly:[...],actions:[{siid,aiid,id,key,label,description,in}],recommended:[id],displayNote,notes}',
    devices: [],
  };

  // 按 tokens.json 顺序，但统一按 控制价值 排序：空调、插座4、插座3、加湿器、温湿度计、网关、电视、扫地机×2、手环
  const order = ['407152163', '2278517622', '697088065', 'blt.3.1r39hls54co03', 'blt.3.1obj8cvf50000', '332614408', '540900688', '1058968818', '1150142540', 'huami.39874/AAAAC12XT88467'];
  const byDid = new Map(devices.map((d) => [String(d.did), d]));
  for (const did of order) {
    const d = byDid.get(did);
    if (!d) { console.error('missing did in tokens.json:', did); continue; }
    const specPath = SPEC[d.model];
    const spec = specPath && fs.existsSync(specPath) ? JSON.parse(fs.readFileSync(specPath, 'utf8')) : null;
    const c = CONTROL[did] || {};
    const entry = {
      did: String(d.did),
      name: d.name,
      model: d.model,
      online: d.isOnline === true,
      localip: d.localip || null,
      mac: d.mac || null,
      pid: d.pid != null ? String(d.pid) : null,
      link: c.link || (String(d.pid) === '6' ? 'ble' : 'wifi'),
      control: {
        path: c.path || 'none',
        canRead: c.canRead === true,
        canWrite: c.canWrite === true,
        tested: c.tested || '',
        onlineNote: c.onlineNote || '',
      },
      spec: spec ? { type: spec.type, file: path.relative(path.join(__dirname, '..'), specPath).replace(/\\/g, '/') } : null,
      writable: [],
      readonly: [],
      actions: [],
      recommended: c.recommended || [],
      displayNote: c.displayNote || '',
      notes: c.notes || '',
    };
    if (spec) {
      for (const s of spec.services) {
        s.__model = d.model;
        for (const p of (s.properties || [])) {
          const { out: prop, writable, readable } = mapProp(s, p, String(d.did));
          if (writable) entry.writable.push(prop);
          else if (readable) {
            // 只读项太多时全部保留（供页面挑），但瘦身：不带 setExample
            entry.readonly.push(prop);
          }
        }
        for (const a of (s.actions || [])) entry.actions.push(mapAction(s, a));
      }
    }
    out.devices.push(entry);
  }
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2), 'utf8');
  console.log('wrote', OUT, fs.statSync(OUT).size, 'bytes,', out.devices.length, 'devices');
  for (const e of out.devices) {
    console.log(`- ${e.name} (${e.model}) did=${e.did} W=${e.writable.length} R=${e.readonly.length} A=${e.actions.length} path=${e.control.path}`);
  }
}

build();
