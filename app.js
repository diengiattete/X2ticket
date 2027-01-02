const ADMIN_EMAIL = "trung@fun.io";
const firebaseConfig = {
  apiKey: "AIzaSyDroRCHXWV_cspD1tbWgvTpr7yF-uqWWPM",
  authDomain: "trungio.firebaseapp.com",
  databaseURL: "https://trungio.firebaseio.com",
  projectId: "trungio"
};

if (!firebase.apps.length) {
  firebase.initializeApp(firebaseConfig);
}

const auth = firebase.auth();
const db = firebase.database();

let globalDeviceData = null;
let currentUser = null;
let allowedGroupsList = ["*"];
let cachedRawLogs = [];
let currentFilteredLogs = [];
let currentLogLimit = 50;
let lastSeenTracker = {};
let deviceOnlineState = {};
let latestGatewayFirmwareVer = null;
let latestNodeFirmwareVer = null;
let wanToGroupsMap = {};

let activeTab = "GROUPED";
let openMobileMenus = {};
let collapsedGroups = {};
let statusFilterMode = "ALL";
let allGroupsCollapsed = false;

function isAdminUser() {
  return !!(currentUser && currentUser.email && currentUser.email.toLowerCase() === ADMIN_EMAIL.toLowerCase());
}

function isGatewayDevice(id, dev) {
  return String(id || "").toLowerCase().includes("gateway") || (dev && dev.type === "gateway");
}

function isExcludedDevice(id, dev) {
  return String(id || "").toLowerCase().includes("8266") || (dev && dev.device_name && String(dev.device_name).toLowerCase().includes("8266"));
}

function getDeviceWanIp(dev) {
  if (!dev) return "";
  const raw = dev.ip_wan || dev.ip || "";
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed === "--" || trimmed === "0.0.0.0") return "";
  return trimmed;
}

function isExplicitlyGrouped(dev) {
  if (!dev || !dev.group) return false;
  const g = String(dev.group).trim();
  return g !== "" && g !== "Chưa Phân Nhóm";
}

function buildWanGroupsMap(data) {
  const map = {};
  if (!data) return map;
  for (let id in data) {
    const dev = data[id];
    if (!dev || isExcludedDevice(id, dev)) continue;
    if (!isExplicitlyGrouped(dev)) continue;
    const wan = getDeviceWanIp(dev);
    if (!wan) continue;
    const groupName = String(dev.group).trim();
    if (!map[wan]) {
      map[wan] = new Set();
    }
    map[wan].add(groupName);
  }
  const result = {};
  for (let wan in map) {
    result[wan] = Array.from(map[wan]).sort((a, b) => a.localeCompare(b, 'vi', { sensitivity: 'base' }));
  }
  return result;
}

function getSuggestedGroupsForDevice(dev) {
  const wan = getDeviceWanIp(dev);
  if (!wan || !wanToGroupsMap[wan]) return [];
  return wanToGroupsMap[wan];
}

function applySuggestedGroup(deviceId, groupName) {
  if (!isAdminUser()) return;
  db.ref("devices/" + deviceId).update({ group: groupName })
    .then(() => showToast(`Đã gán thiết bị vào nhóm "${groupName}"`, "success"))
    .catch(err => showToast("Lỗi khi gán nhóm: " + err.message, "error"));
}

function syncTabVisibility() {
  const admin = isAdminUser();
  const tabBar = document.getElementById("deviceTabBar");
  const tabUnassigned = document.getElementById("tabUnassigned");
  if (tabBar) tabBar.style.display = admin ? "flex" : "none";
  if (tabUnassigned) tabUnassigned.style.display = admin ? "inline-flex" : "none";
  if (!admin && activeTab === "UNASSIGNED") {
    activeTab = "GROUPED";
  }
}

function switchDeviceTab(tabName) {
  syncTabVisibility();
  if (tabName === "UNASSIGNED" && !isAdminUser()) {
    activeTab = "GROUPED";
  } else {
    activeTab = tabName;
  }

  const btnGrouped = document.getElementById("tabGrouped");
  const btnUnassigned = document.getElementById("tabUnassigned");
  const groupFilterBox = document.getElementById("groupFilterBox");
  const btnToggleAll = document.getElementById("btnToggleAllGroups");
  const cardTitle = document.getElementById("cardMainTitle");
  const pcHead = document.getElementById("pc-table-head");

  if (btnGrouped) btnGrouped.classList.toggle("active", activeTab === "GROUPED");
  if (btnUnassigned) btnUnassigned.classList.toggle("active", activeTab === "UNASSIGNED");

  const isUnassignedTab = activeTab === "UNASSIGNED";
  if (groupFilterBox) groupFilterBox.style.display = isUnassignedTab ? "none" : "block";
  if (btnToggleAll) btnToggleAll.style.display = isUnassignedTab ? "none" : "inline-flex";

  if (cardTitle) {
    cardTitle.innerHTML = isUnassignedTab
      ? `<i class="fa-solid fa-folder-open" style="color: var(--accent-yellow);"></i> Thiết bị chưa phân nhóm & gợi ý theo IP WAN`
      : `<i class="fa-solid fa-server"></i> Theo dõi & quản lý thiết bị`;
  }

  if (pcHead) {
    pcHead.innerHTML = isUnassignedTab
      ? `<tr>
          <th>Trạng Thái</th>
          <th>Tên Trạm / Thiết Bị</th>
          <th>Gợi Ý Nhóm (IP WAN)</th>
          <th>Thông Số Xung (IN / OUT)</th>
          <th>Nhiệt Độ / Điện Áp</th>
          <th>IP WAN / LAN</th>
          <th>FW / MAC</th>
          <th style="text-align: right;">Thao Tác</th>
        </tr>`
      : `<tr>
          <th>Trạng Thái</th>
          <th>Tên Trạm / Thiết Bị</th>
          <th>Nhóm</th>
          <th>Thông Số Xung (IN / OUT)</th>
          <th>Nhiệt Độ / Điện Áp</th>
          <th>IP WAN / LAN</th>
          <th>FW / MAC</th>
          <th style="text-align: right;">Thao Tác</th>
        </tr>`;
  }

  renderDevices();
}

function showToast(message, type = "info") {
  const container = document.getElementById("toastContainer");
  if (!container) return;
  const toast = document.createElement("div");
  toast.className = `toast-msg ${type}`;
  toast.innerText = message;
  container.appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, 3000);
}

function compareSemver(a, b) {
  const pa = String(a || "0.0.0").split(".").map(n => parseInt(n, 10) || 0);
  const pb = String(b || "0.0.0").split(".").map(n => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

function encodeEmail(email) {
  return email.replace(/\./g, '_dot_').replace(/@/g, '_at_');
}

function decodeEmail(key) {
  return key.replace(/_dot_/g, '.').replace(/_at_/g, '@');
}

async function updateMasterPublicIP() {
  console.log("[IP WAN] Bỏ qua tra cứu IP phía client để tránh lỗi CORS.");
}

auth.onAuthStateChanged((user) => {
  if (user) {
    localStorage.setItem("fc_has_session", "1");
    currentUser = user;
    document.getElementById("loginScreen").style.display = "none";
    document.getElementById("dashboardScreen").style.display = "block";

    const isAdmin = isAdminUser();
    const badgeEl = document.getElementById("userBadge");
    const btnUsersPerm = document.getElementById("btnUsersPerm");

    badgeEl.className = isAdmin ? "role-badge" : "role-badge readonly";
    badgeEl.innerHTML = isAdmin
      ? `<i class="fa-solid fa-user-shield"></i> ${user.email} (ADMIN)`
      : `<i class="fa-solid fa-eye"></i> ${user.email}`;

    btnUsersPerm.style.display = isAdmin ? "inline-block" : "none";
    syncTabVisibility();

    fetchUserPermissions(user.email, () => {
      updateMasterPublicIP();
      listenToDatabase();
    });
  } else {
    localStorage.removeItem("fc_has_session");
    currentUser = null;
    document.getElementById("loginScreen").style.display = "flex";
    document.getElementById("dashboardScreen").style.display = "none";
  }
});

function fetchUserPermissions(email, callback) {
  const isAdmin = (email.toLowerCase() === ADMIN_EMAIL.toLowerCase());
  if (isAdmin) {
    allowedGroupsList = ["*"];
    if (callback) callback();
    return;
  }

  const emailKey = encodeEmail(email.toLowerCase());
  db.ref("users_permission/" + emailKey).once("value", (snapshot) => {
    const permData = snapshot.val();
    if (permData && permData.allowed_groups) {
      allowedGroupsList = permData.allowed_groups;
    } else {
      allowedGroupsList = [];
    }
    if (callback) callback();
  }, (err) => {
    allowedGroupsList = [];
    if (callback) callback();
  });
}

function handleLogin(e) {
  e.preventDefault();
  const email = document.getElementById("email").value.trim();
  const password = document.getElementById("password").value.trim();
  const btnLogin = document.getElementById("btnLogin");

  btnLogin.innerText = "ĐANG XÁC THỰC...";
  btnLogin.disabled = true;

  auth.signInWithEmailAndPassword(email, password)
    .catch((error) => {
      showToast("Lỗi đăng nhập: " + error.message, "error");
      btnLogin.innerText = "ĐĂNG NHẬP";
      btnLogin.disabled = false;
    });
}

function logout() {
  localStorage.removeItem("fc_has_session");
  auth.signOut().then(() => location.reload());
}

function setStatusFilter(mode) {
  statusFilterMode = mode;
  document.querySelectorAll(".kpi-card").forEach(el => el.classList.remove("active-filter"));
  const mapId = {
    ALL: "kpiAll",
    ONLINE: "kpiOnline",
    OFFLINE: "kpiOffline",
    ERROR: "kpiError"
  };
  const activeEl = document.getElementById(mapId[mode]);
  if (activeEl) activeEl.classList.add("active-filter");
  renderDevices();
}

function toggleGroupCollapse(groupKey) {
  collapsedGroups[groupKey] = !collapsedGroups[groupKey];
  renderDevices();
}

function toggleAllGroups() {
  if (!globalDeviceData) return;
  allGroupsCollapsed = !allGroupsCollapsed;
  const groups = new Set();
  for (let id in globalDeviceData) {
    let dev = globalDeviceData[id];
    if (isExcludedDevice(id, dev)) continue;
    if (!isExplicitlyGrouped(dev)) continue;
    let devGroup = String(dev.group).trim();
    if (isGroupAllowed(devGroup)) groups.add(devGroup);
  }
  groups.forEach(g => {
    collapsedGroups[g] = allGroupsCollapsed;
  });
  const btn = document.getElementById("btnToggleAllGroups");
  if (btn) {
    btn.innerHTML = allGroupsCollapsed
      ? `<i class="fa-solid fa-up-right-and-down-left-from-center"></i> Mở tất cả`
      : `<i class="fa-solid fa-down-left-and-up-right-to-center"></i> Thu gọn tất cả`;
  }
  renderDevices();
}

function restartSpecificMaster(deviceId, deviceDisplayName) {
  if (!isAdminUser()) return;

  let existingModal = document.getElementById("actionChoiceModal");
  if (existingModal) existingModal.remove();

  let modalHtml = `
    <div id="actionChoiceModal" style="position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: rgba(0,0,0,0.6); display: flex; align-items: center; justify-content: center; z-index: 9999;">
      <div style="background: var(--bg-card, #1e293b); padding: 24px; border-radius: 12px; width: 340px; text-align: center; box-shadow: 0 4px 20px rgba(0,0,0,0.5); border: 1px solid var(--border-color, #334155);">
        <h3 style="margin-bottom: 10px; color: var(--text-main, #f8fafc); font-size: 18px;"><i class="fa-solid fa-terminal"></i> Chọn Lệnh Cho Master</h3>
        <p style="margin-bottom: 20px; color: var(--text-muted, #94a3b8); font-size: 13px;">Thiết bị: <b>${deviceDisplayName}</b></p>
        <div style="display: flex; flex-direction: column; gap: 10px;">
          <button id="btnChoiceRestart" style="background: #f59e0b; color: white; border: none; padding: 10px 15px; border-radius: 6px; font-weight: bold; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 8px; font-size: 14px;">
            <i class="fa-solid fa-power-off"></i> Khởi động lại (Restart)
          </button>
          <button id="btnChoiceUpdate" style="background: #3b82f6; color: white; border: none; padding: 10px 15px; border-radius: 6px; font-weight: bold; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 8px; font-size: 14px;">
            <i class="fa-solid fa-cloud-arrow-down"></i> Cập nhật OTA (Update)
          </button>
          <button id="btnChoiceViewLog" style="background: #10b981; color: white; border: none; padding: 10px 15px; border-radius: 6px; font-weight: bold; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 8px; font-size: 14px;">
            <i class="fa-solid fa-clock-rotate-left"></i> Xem Nhật Ký
          </button>
          <button id="btnChoiceCancel" style="background: transparent; color: var(--text-muted, #94a3b8); border: 1px solid var(--border-color, #334155); padding: 8px 15px; border-radius: 6px; cursor: pointer; margin-top: 5px; font-size: 13px;">
            Hủy bỏ
          </button>
        </div>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML('beforeend', modalHtml);

  document.getElementById("btnChoiceRestart").onclick = function() {
    document.getElementById("actionChoiceModal").remove();
    sendMasterCommand(deviceId, "restart");
  };

  document.getElementById("btnChoiceUpdate").onclick = function() {
    document.getElementById("actionChoiceModal").remove();
    sendMasterCommand(deviceId, "update");
  };

  document.getElementById("btnChoiceViewLog").onclick = function() {
    document.getElementById("actionChoiceModal").remove();
    viewHourlyLog(deviceId);
  };

  document.getElementById("btnChoiceCancel").onclick = function() {
    document.getElementById("actionChoiceModal").remove();
  };
}

function sendMasterCommand(deviceId, commandVal) {
  db.ref("devices/" + deviceId).update({
    command: commandVal,
    command_time: firebase.database.ServerValue.TIMESTAMP
  }).then(() => {
    showToast(`Đã gửi lệnh "${commandVal}" tới ${deviceId}`, "success");
  }).catch(err => {
    showToast("Lỗi khi gửi lệnh: " + err.message, "error");
  });
}

function computeLatestFirmwares(data) {
  let maxGw = null;
  let maxNode = null;
  if (!data) {
    latestGatewayFirmwareVer = null;
    latestNodeFirmwareVer = null;
    return;
  }
  for (let id in data) {
    let dev = data[id];
    if (!dev || !dev.firmware || dev.firmware === "1.0.0") continue;
    if (isExcludedDevice(id, dev)) continue;

    if (isGatewayDevice(id, dev)) {
      if (!maxGw || compareSemver(dev.firmware, maxGw) > 0) {
        maxGw = dev.firmware;
      }
    } else {
      if (!maxNode || compareSemver(dev.firmware, maxNode) > 0) {
        maxNode = dev.firmware;
      }
    }
  }
  latestGatewayFirmwareVer = maxGw;
  latestNodeFirmwareVer = maxNode;
}

function tickLiveStatuses() {
  if (!globalDeviceData) return;
  const now = Date.now();
  let stateChanged = false;

  for (let id in globalDeviceData) {
    let dev = globalDeviceData[id];
    if (!dev || isExcludedDevice(id, dev)) continue;
    let lastSeenTime = dev.last_seen ? Number(dev.last_seen) : 0;
    let timeDiffSec = Math.floor((now - lastSeenTime) / 1000);
    let isOnline = (dev.status === "ONLINE") && (timeDiffSec <= 60) && (lastSeenTime > 0);
    let isBlinking = lastSeenTracker[id] && (now < lastSeenTracker[id].blinkUntil);

    if (deviceOnlineState[id] !== isOnline) {
      deviceOnlineState[id] = isOnline;
      stateChanged = true;
    }

    document.querySelectorAll(`.live-dot-${CSS.escape(id)}`).forEach(dot => {
      if (isBlinking) dot.classList.add("dot-blinking");
      else dot.classList.remove("dot-blinking");
    });
  }

  if (stateChanged) {
    renderDevices();
  }
}

function listenToDatabase() {
  db.ref("devices").on("value", (snapshot) => {
    const newData = snapshot.val();
    const clientNow = Date.now();

    if (newData) {
      for (let id in newData) {
        let dev = newData[id];

        if (dev.firmware === "1.0.0" || id.length < 5 || id.includes(":") || id.includes("§") || id.includes("ò")) {
          db.ref("devices/" + id).remove().catch(err => console.error(err));
          db.ref("logs/" + id).remove().catch(err => console.error(err));
          continue;
        }

        let currentLastSeen = dev.last_seen ? Number(dev.last_seen) : 0;

        if (!lastSeenTracker[id]) {
          lastSeenTracker[id] = { val: currentLastSeen, blinkUntil: 0 };
        } else if (lastSeenTracker[id].val !== currentLastSeen && currentLastSeen > 0) {
          lastSeenTracker[id].val = currentLastSeen;
          lastSeenTracker[id].blinkUntil = clientNow + 3000;
        }
      }
    }

    globalDeviceData = newData;
    wanToGroupsMap = buildWanGroupsMap(globalDeviceData);
    computeLatestFirmwares(globalDeviceData);
    if (globalDeviceData) updateGroupDropdown(globalDeviceData);
    renderDevices();
  }, (error) => showToast("Lỗi truy cập dữ liệu: " + error.message, "error"));

  if (!window.__fcTickTimer) {
    window.__fcTickTimer = setInterval(tickLiveStatuses, 1000);
  }
}

function formatWithoutYear(timestamp) {
  if (!timestamp) return "Chưa xác định";
  let dateObj = new Date(timestamp);
  let timeStr = dateObj.toLocaleTimeString("vi-VN", { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  let day = String(dateObj.getDate()).padStart(2, '0');
  let month = String(dateObj.getMonth() + 1).padStart(2, '0');
  return `${day}/${month}, ${timeStr}`;
}

function isGroupAllowed(devGroup) {
  if (allowedGroupsList.includes("*")) return true;
  return allowedGroupsList.includes(devGroup);
}

function updateKpiBar(devicesList, now) {
  let total = devicesList.length;
  let online = 0;
  let offline = 0;
  let errCount = 0;

  devicesList.forEach(({ id, dev }) => {
    let lastSeenTime = dev.last_seen ? Number(dev.last_seen) : 0;
    let timeDiffSec = Math.floor((now - lastSeenTime) / 1000);
    let isOnline = (dev.status === "ONLINE") && (timeDiffSec <= 60) && (lastSeenTime > 0);
    deviceOnlineState[id] = isOnline;

    if (isOnline) online++;
    else offline++;

    let inCnt = dev.input_count ?? 0;
    let ratio = dev.ratio !== undefined ? parseFloat(dev.ratio) : 0.0;
    let isRatioError = (inCnt > 0) && (ratio < 1.95 || ratio > 2.05);
    if (isRatioError) errCount++;
  });

  const elTotal = document.getElementById("kpiTotalCount");
  const elOnline = document.getElementById("kpiOnlineCount");
  const elOffline = document.getElementById("kpiOfflineCount");
  const elErr = document.getElementById("kpiErrorCount");
  if (elTotal) elTotal.innerText = total;
  if (elOnline) elOnline.innerText = online;
  if (elOffline) elOffline.innerText = offline;
  if (elErr) elErr.innerText = errCount;
}

function buildDeviceRowHtml(id, dev, isUnassignedTab, now, isAdmin) {
  let isGateway = isGatewayDevice(id, dev);
  let topCodeHtml = "";
  let customName = dev.custom_name || (isGateway ? "Gateway Trung Tâm" : "Chưa đặt tên");

  if (isGateway) {
    topCodeHtml = `<span class="device-esp-id" style="color: var(--accent-orange);"><i class="fa-solid fa-network-wired"></i> GATEWAY SYSTEM</span>`;
  } else {
    let cleanId = id.replace(/^ESP_/, '');
    topCodeHtml = `<span class="device-esp-id"><i class="fa-solid fa-microchip"></i> ESP_${cleanId}</span>`;
  }

  let macAddr = dev.mac || id;
  let fwVer = dev.firmware || "1.0.0";
  let targetLatestFw = isGateway ? latestGatewayFirmwareVer : latestNodeFirmwareVer;
  let isOutdatedFw = targetLatestFw && fwVer !== "1.0.0" && compareSemver(fwVer, targetLatestFw) < 0;
  let fwClass = isOutdatedFw ? "badge-fw outdated" : "badge-fw";
  let fwTitle = isOutdatedFw && targetLatestFw
    ? `Bản mới nhất (${isGateway ? 'Gateway' : 'ESP'}): v${targetLatestFw}`
    : "";

  let ipWan = dev.ip_wan || dev.ip || "--";
  let ipLocal = dev.ip_local || "--";

  let lastSeenTime = dev.last_seen ? Number(dev.last_seen) : 0;
  let timeDiffSec = Math.floor((now - lastSeenTime) / 1000);
  let mobileLastSeenText = formatWithoutYear(lastSeenTime);

  let isOnline = (dev.status === "ONLINE") && (timeDiffSec <= 60) && (lastSeenTime > 0);
  deviceOnlineState[id] = isOnline;

  let inCnt = dev.input_count ?? 0;
  let outCnt = dev.output_count ?? 0;
  let ratio = dev.ratio !== undefined ? parseFloat(dev.ratio) : 0.0;

  let tempVal = dev.temperature ?? dev.temp;
  let tempDisplay = tempVal !== undefined ? `${parseFloat(tempVal).toFixed(1)} °C` : "--";
  let voltVal = dev.voltage ?? dev.vcc;
  let voltDisplay = voltVal !== undefined ? `${parseFloat(voltVal).toFixed(2)} V` : "--";

  let isRatioError = (inCnt > 0) && (ratio < 1.95 || ratio > 2.05);
  let hasAlert = !isOnline || isRatioError;

  let isBlinking = lastSeenTracker[id] && (now < lastSeenTracker[id].blinkUntil);
  let dotClass = isBlinking ? "dot-blinking" : "";

  let statusHTML = "";
  let statusMobileHTML = "";

  if (isOnline) {
    statusHTML = `<span class="status-badge status-online"><i class="fa-solid fa-circle live-dot-${id} ${dotClass}" style="font-size:6px;"></i> ONLINE</span>`;
    statusMobileHTML = `<span class="status-online-dot"><i class="fa-solid fa-circle live-dot-${id} ${dotClass}" style="font-size:6px; color: var(--accent-green);"></i></span>`;
  } else {
    let lastSeenStr = formatWithoutYear(lastSeenTime);
    statusHTML = `
      <span class="status-badge status-offline"><i class="fa-solid fa-circle-xmark" style="font-size:8px;"></i> OFFLINE</span>
      <span class="info-sub" style="color: var(--accent-red);">${lastSeenStr}</span>
    `;
    statusMobileHTML = `<span class="status-offline-dot" title="Offline: ${lastSeenStr}"><i class="fa-solid fa-circle" style="font-size:6px; color: var(--accent-red);"></i></span>`;
  }

  let pulseColumnHTML = "";
  let pulseMobileHTML = "";
  if (isGateway) {
    pulseColumnHTML = `<span style="color: var(--text-muted); font-size: 11px;"><i class="fa-solid fa-server"></i> Điều phối trung tâm</span>`;
    pulseMobileHTML = `<span style="color: var(--text-muted); font-size: 11px;">Điều phối trung tâm</span>`;
  } else {
    let pulseContainerClass = isRatioError ? "pulse-container-error" : "pulse-container-normal";

    pulseColumnHTML = `
      <div class="${pulseContainerClass}">
        IN: <span class="pulse-counter pulse-in">${inCnt}</span> |
        OUT: <span class="pulse-counter pulse-out">${outCnt}</span>
      </div>
    `;

    let mobilePulseStyle = isRatioError
      ? "background: rgba(248, 113, 113, 0.2); border: 1px solid var(--accent-red); color: var(--accent-red);"
      : "background: rgba(15, 23, 42, 0.6); border: 1px solid var(--border-color);";

    pulseMobileHTML = `
      <div style="${mobilePulseStyle} padding: 4px 7px; border-radius: 7px; font-family: monospace; font-size: 11px; font-weight: 700; white-space: nowrap;">
        <span style="color: #60a5fa;">IN:${inCnt}</span> | <span style="color: #f43f5e;">OUT:${outCnt}</span> | <span style="color: var(--accent-green);">v${fwVer}</span>
      </div>
    `;
  }

  let groupOrSuggestionHtml = "";
  let mobileSuggestionHtml = "";
  let rawGroupVal = (dev.group || "").trim();

  if (isUnassignedTab) {
    const suggestions = getSuggestedGroupsForDevice(dev);
    if (suggestions.length > 0) {
      groupOrSuggestionHtml = `<div class="suggest-box">${suggestions.map(g => {
        const safeG = g.replace(/'/g, "\\'");
        return `<span class="suggest-chip"><i class="fa-solid fa-lightbulb"></i> <b>${g}</b> <button type="button" class="btn-apply-suggest" onclick="applySuggestedGroup('${id}', '${safeG}')">Áp dụng</button></span>`;
      }).join("")}</div>`;

      mobileSuggestionHtml = `<div class="mobile-extra-info" style="flex-direction:column; align-items:flex-start; gap:3px;">${suggestions.map(g => {
        const safeG = g.replace(/'/g, "\\'");
        return `<span class="suggest-chip"><i class="fa-solid fa-lightbulb"></i> Gợi ý: <b>${g}</b> <button type="button" class="btn-apply-suggest" onclick="applySuggestedGroup('${id}', '${safeG}')">Áp dụng</button></span>`;
      }).join("")}</div>`;
    } else {
      groupOrSuggestionHtml = `<span style="color: var(--text-muted); font-size: 11px;">Không có gợi ý IP WAN</span>`;
      mobileSuggestionHtml = `<div class="mobile-extra-info"><span>Gợi ý IP WAN: Không có</span></div>`;
    }
  } else {
    let displayGroup = rawGroupVal || "Chưa Phân Nhóm";
    groupOrSuggestionHtml = `<span class="badge-group">${displayGroup}</span>`;
  }

  let safeCustomName = (dev.custom_name || "").replace(/'/g, "\\'");
  let safeGroupForModal = rawGroupVal.replace(/'/g, "\\'");
  let actionTd = `
    <div class="action-group">
      ${isGateway && isAdmin ? `<button class="btn-restart" onclick="restartSpecificMaster('${id}', '${safeCustomName}')"><i class="fa-solid fa-power-off"></i> Restart</button>` : ''}
      ${!isGateway ? `<button class="btn-log" onclick="viewHourlyLog('${id}')"><i class="fa-solid fa-clock-rotate-left"></i> Nhật Ký</button>` : ''}
      ${isAdmin ? `
        <button class="btn-edit" onclick="openEditModal('${id}', '${safeCustomName}', '${safeGroupForModal}')"><i class="fa-solid fa-pen"></i> Sửa</button>
        <button class="btn-delete" onclick="deleteDevice('${id}', '${customName}')"><i class="fa-solid fa-trash-can"></i> Xóa</button>
      ` : ''}
    </div>
  `;

  let isMenuOpen = openMobileMenus[id] ? "active" : "";
  let cardBgStyle = openMobileMenus[id] ? "background: rgba(56, 189, 248, 0.08);" : "";
  let rowAlertClass = hasAlert ? "row-alert" : "";
  let cardAlertClass = hasAlert ? "card-alert" : "";

  const pcRow = `
    <tr class="${rowAlertClass}">
      <td>${statusHTML}</td>
      <td>
        <div class="device-name-container">
          ${topCodeHtml}
          <span class="device-custom-name">${customName}</span>
        </div>
      </td>
      <td>${groupOrSuggestionHtml}</td>
      <td>${pulseColumnHTML}</td>
      <td>
        <div class="env-box">
          <div class="env-item"><i class="fa-solid fa-temperature-half" style="color: var(--accent-orange);"></i> <b>${tempDisplay}</b></div>
          <div class="env-item"><i class="fa-solid fa-bolt" style="color: var(--accent-yellow);"></i> <b>${voltDisplay}</b></div>
        </div>
      </td>
      <td>
        <div class="ip-box">
          <div><i class="fa-solid fa-globe" style="color: var(--accent-blue);"></i> WAN: <b>${ipWan}</b></div>
          <div style="color: var(--text-muted);"><i class="fa-solid fa-network-wired"></i> LAN: ${ipLocal}</div>
        </div>
      </td>
      <td>
        <div class="fw-mac-box">
          <span class="${fwClass}" title="${fwTitle}">v${fwVer}</span>
          <span class="badge-mac">${macAddr}</span>
        </div>
      </td>
      <td style="text-align: right;">${actionTd}</td>
    </tr>
  `;

  const mobileCard = `
    <div class="device-mobile-card ${cardAlertClass}" id="row-${id}" style="${cardBgStyle}">
      <div class="mobile-card-main" onclick="toggleMobileMenu('${id}')">
        <div style="display: flex; align-items: center; gap: 6px;">
          ${statusMobileHTML}
          <div class="device-name-container">
            ${topCodeHtml}
            <span class="device-custom-name" style="font-size: 12px;">${customName} <i class="fa-solid fa-chevron-down" style="font-size: 9px; opacity: 0.5;"></i></span>
          </div>
        </div>
        <div>${pulseMobileHTML}</div>
      </div>

      <div class="mobile-dropdown-menu ${isMenuOpen}" id="menu-${id}">
        ${mobileSuggestionHtml}
        <div class="mobile-extra-info">
          <span><b>Nhiệt độ:</b> <span style="color: var(--accent-orange);"><i class="fa-solid fa-temperature-half"></i> ${tempDisplay}</span></span>
          <span><b>Điện áp:</b> <span style="color: var(--accent-yellow);"><i class="fa-solid fa-bolt"></i> ${voltDisplay}</span></span>
        </div>
        <div class="mobile-extra-info">
          <span class="mobile-lastseen"><i class="fa-regular fa-clock"></i> LastSeen: ${mobileLastSeenText}</span>
          <span><b>FW:</b> <span class="${fwClass}" title="${fwTitle}">v${fwVer}</span></span>
        </div>
        <div class="mobile-extra-info" style="font-family: monospace;">
          <span>WAN: ${ipWan}</span>
          <span>LAN: ${ipLocal}</span>
        </div>
        <div class="mobile-extra-info" style="font-family: monospace; font-size: 10px; color: var(--accent-blue);">
          MAC: ${macAddr}
        </div>
        <div style="margin-top: 4px;">
          ${actionTd}
        </div>
      </div>
    </div>
  `;

  return { pcRow, mobileCard };
}

function renderDevices() {
  syncTabVisibility();
  const pcTbody = document.getElementById("pc-table-body");
  const mobileContainer = document.getElementById("mobile-cards-container");
  const filterValue = document.getElementById("groupFilter").value;
  const searchVal = (document.getElementById("deviceSearch")?.value || "").trim().toLowerCase();
  const isAdmin = isAdminUser();

  if (activeTab === "UNASSIGNED" && !isAdmin) {
    activeTab = "GROUPED";
  }
  const isUnassignedTab = activeTab === "UNASSIGNED";

  pcTbody.innerHTML = "";
  mobileContainer.innerHTML = "";

  if (!globalDeviceData) {
    updateKpiBar([], Date.now());
    const tabGroupedCount = document.getElementById("tabGroupedCount");
    const tabUnassignedCount = document.getElementById("tabUnassignedCount");
    if (tabGroupedCount) tabGroupedCount.innerText = "0";
    if (tabUnassignedCount) tabUnassignedCount.innerText = "0";
    pcTbody.innerHTML = `<tr><td colspan="8" style="text-align:center; color: var(--text-muted); padding:24px;">Chưa có thiết bị nào trong cơ sở dữ liệu.</td></tr>`;
    mobileContainer.innerHTML = `<div style="text-align:center; color: var(--text-muted); padding: 24px;">Chưa có thiết bị nào trong cơ sở dữ liệu.</div>`;
    return;
  }

  const now = Date.now();
  let groupedPermitted = [];
  let unassignedAll = [];

  for (let id in globalDeviceData) {
    let dev = globalDeviceData[id];
    if (isExcludedDevice(id, dev)) continue;
    if (isExplicitlyGrouped(dev)) {
      let devGroup = String(dev.group).trim();
      if (isGroupAllowed(devGroup)) {
        groupedPermitted.push({ id, dev, devGroup });
      }
    } else {
      unassignedAll.push({ id, dev, devGroup: "Chưa Phân Nhóm" });
    }
  }

  const tabGroupedCount = document.getElementById("tabGroupedCount");
  const tabUnassignedCount = document.getElementById("tabUnassignedCount");
  if (tabGroupedCount) tabGroupedCount.innerText = String(groupedPermitted.length);
  if (tabUnassignedCount) tabUnassignedCount.innerText = String(unassignedAll.length);

  const activePool = isUnassignedTab ? unassignedAll : groupedPermitted;
  updateKpiBar(activePool, now);

  let filteredItems = [];
  activePool.forEach(({ id, dev, devGroup }) => {
    if (!isUnassignedTab && filterValue !== "ALL" && devGroup !== filterValue) return;

    let lastSeenTime = dev.last_seen ? Number(dev.last_seen) : 0;
    let timeDiffSec = Math.floor((now - lastSeenTime) / 1000);
    let isOnline = (dev.status === "ONLINE") && (timeDiffSec <= 60) && (lastSeenTime > 0);
    let inCnt = dev.input_count ?? 0;
    let ratio = dev.ratio !== undefined ? parseFloat(dev.ratio) : 0.0;
    let isRatioError = (inCnt > 0) && (ratio < 1.95 || ratio > 2.05);

    if (statusFilterMode === "ONLINE" && !isOnline) return;
    if (statusFilterMode === "OFFLINE" && isOnline) return;
    if (statusFilterMode === "ERROR" && !isRatioError) return;

    if (searchVal) {
      const suggestionsText = isUnassignedTab ? getSuggestedGroupsForDevice(dev).join(" ") : "";
      const hay = [
        id,
        dev.custom_name || "",
        dev.mac || "",
        dev.ip_wan || "",
        dev.ip || "",
        dev.ip_local || "",
        devGroup,
        suggestionsText
      ].join(" ").toLowerCase();
      if (!hay.includes(searchVal)) return;
    }

    filteredItems.push({ id, dev, devGroup });
  });

  if (filteredItems.length === 0) {
    pcTbody.innerHTML = `<tr><td colspan="8" style="text-align:center; color: var(--text-muted); padding:24px;">Không tìm thấy thiết bị phù hợp.</td></tr>`;
    mobileContainer.innerHTML = `<div style="text-align:center; color: var(--text-muted); padding: 24px;">Không tìm thấy thiết bị phù hợp.</div>`;
    return;
  }

  if (isUnassignedTab) {
    filteredItems.sort((a, b) => {
      let isGatewayA = isGatewayDevice(a.id, a.dev);
      let isGatewayB = isGatewayDevice(b.id, b.dev);
      let nameA = a.dev.custom_name || (isGatewayA ? "Gateway Trung Tâm" : a.id);
      let nameB = b.dev.custom_name || (isGatewayB ? "Gateway Trung Tâm" : b.id);
      return nameA.localeCompare(nameB, 'vi', { sensitivity: 'base' });
    });

    let mobileHtml = `<div class="mobile-group-section">`;
    filteredItems.forEach(({ id, dev }) => {
      const { pcRow, mobileCard } = buildDeviceRowHtml(id, dev, true, now, isAdmin);
      pcTbody.innerHTML += pcRow;
      mobileHtml += mobileCard;
    });
    mobileHtml += `</div>`;
    mobileContainer.innerHTML = mobileHtml;
    return;
  }

  let groupsMap = {};
  filteredItems.forEach(({ id, dev, devGroup }) => {
    if (!groupsMap[devGroup]) {
      groupsMap[devGroup] = [];
    }
    groupsMap[devGroup].push({ id, dev });
  });

  let sortedGroups = Object.keys(groupsMap).sort((a, b) => a.localeCompare(b));

  sortedGroups.forEach(devGroup => {
    groupsMap[devGroup].sort((a, b) => {
      let isGatewayA = isGatewayDevice(a.id, a.dev);
      let isGatewayB = isGatewayDevice(b.id, b.dev);

      let nameA = a.dev.custom_name || (isGatewayA ? "Gateway Trung Tâm" : a.id);
      let nameB = b.dev.custom_name || (isGatewayB ? "Gateway Trung Tâm" : b.id);

      return nameA.localeCompare(nameB, 'vi', { sensitivity: 'base' });
    });

    const isCollapsed = !!collapsedGroups[devGroup];
    const safeGroupKey = encodeURIComponent(devGroup);
    const toggleIcon = isCollapsed ? "fa-chevron-down" : "fa-chevron-up";
    const toggleText = isCollapsed ? "Xổ ra" : "Thu gọn";

    pcTbody.innerHTML += `
      <tr class="group-header-row">
        <td colspan="8" style="font-weight: 700; color: var(--accent-blue); font-size: 13px;">
          <div class="group-header-flex">
            <span><i class="fa-solid fa-layer-group" style="margin-right: 6px;"></i> NHÓM: ${devGroup} <span style="font-weight: 400; color: var(--text-muted); font-size: 11px;">(${groupsMap[devGroup].length} thiết bị)</span></span>
            <button type="button" class="btn-toggle-group" onclick="toggleGroupCollapse(decodeURIComponent('${safeGroupKey}'))">
              <i class="fa-solid ${toggleIcon}"></i> ${toggleText}
            </button>
          </div>
        </td>
      </tr>
    `;

    let mobileGroupHTML = `
      <div class="mobile-group-section">
        <div class="mobile-group-header-card">
          <span><i class="fa-solid fa-layer-group" style="margin-right: 4px;"></i> NHÓM: ${devGroup} (${groupsMap[devGroup].length})</span>
          <button type="button" class="btn-toggle-group" onclick="toggleGroupCollapse(decodeURIComponent('${safeGroupKey}'))">
            <i class="fa-solid ${toggleIcon}"></i> ${toggleText}
          </button>
        </div>
    `;

    if (!isCollapsed) {
      groupsMap[devGroup].forEach(item => {
        const { pcRow, mobileCard } = buildDeviceRowHtml(item.id, item.dev, false, now, isAdmin);
        pcTbody.innerHTML += pcRow;
        mobileGroupHTML += mobileCard;
      });
    }

    mobileGroupHTML += `</div>`;
    mobileContainer.innerHTML += mobileGroupHTML;
  });
}

function toggleMobileMenu(deviceId) {
  if (window.innerWidth > 768) return;

  const menuEl = document.getElementById("menu-" + deviceId);
  const rowEl = document.getElementById("row-" + deviceId);

  if (menuEl) {
    menuEl.classList.toggle("active");
    const isOpen = menuEl.classList.contains("active");
    openMobileMenus[deviceId] = isOpen;

    if (isOpen) {
      rowEl.style.background = "rgba(56, 189, 248, 0.08)";
    } else {
      rowEl.style.background = "var(--bg-surface)";
    }
  }
}

function updateGroupDropdown(data) {
  const filterSelect = document.getElementById("groupFilter");
  const currentSelected = filterSelect.value;
  let groups = new Set();
  for (let id in data) {
    if (isExcludedDevice(id, data[id])) continue;
    if (!isExplicitlyGrouped(data[id])) continue;
    let devGroup = String(data[id].group).trim();
    if (isGroupAllowed(devGroup)) {
      groups.add(devGroup);
    }
  }

  let optionsHTML = '<option value="ALL">-- Tất cả nhóm --</option>';
  Array.from(groups).sort((a, b) => a.localeCompare(b, 'vi', { sensitivity: 'base' })).forEach(g => {
    optionsHTML += `<option value="${g}">${g}</option>`;
  });
  filterSelect.innerHTML = optionsHTML;
  filterSelect.value = groups.has(currentSelected) || currentSelected === "ALL" ? currentSelected : "ALL";
}

function openEditModal(deviceId, currentCustomName, currentGroup) {
  if (!isAdminUser()) return;
  document.getElementById("editDeviceId").value = deviceId;
  document.getElementById("editDeviceName").value = currentCustomName;
  document.getElementById("editGroupName").value = currentGroup;
  document.getElementById("editModal").style.display = "flex";
}

function openUsersModal() {
  if (!isAdminUser()) return;
  document.getElementById("usersModal").style.display = "flex";
  loadUserPermissionsList();
}

function loadUserPermissionsList() {
  const tbody = document.getElementById("userPermTableBody");
  tbody.innerHTML = `<tr><td colspan="3" style="text-align:center; color:var(--text-muted);">Đang tải danh sách...</td></tr>`;

  db.ref("users_permission").once("value", (snapshot) => {
    const data = snapshot.val();
    if (!data) {
      tbody.innerHTML = `<tr><td colspan="3" style="text-align:center; color:var(--text-muted);">Chưa có phân quyền nào.</td></tr>`;
      return;
    }

    let html = "";
    for (let emailKey in data) {
      let originalEmail = decodeEmail(emailKey);
      let groupsArr = data[emailKey].allowed_groups || [];
      let groupsStr = groupsArr.join(", ");

      html += `<tr>
        <td><b>${originalEmail}</b></td>
        <td><span class="badge-group">${groupsStr}</span></td>
        <td style="text-align:right;">
          <button class="btn-delete" style="padding:2px 6px;" onclick="deleteUserPermission('${emailKey}', '${originalEmail}')"><i class="fa-solid fa-trash"></i></button>
        </td>
      </tr>`;
    }
    tbody.innerHTML = html;
  });
}

async function saveUserAndPermissions() {
  if (!isAdminUser()) return;

  const email = document.getElementById("permUserEmail").value.trim().toLowerCase();
  const password = document.getElementById("permUserPassword").value.trim();
  const groupsRaw = document.getElementById("permGroups").value.trim();
  const btnSave = document.getElementById("btnSaveUser");

  if (!email) {
    showToast("Vui lòng nhập Email tài khoản!", "error");
    return;
  }

  let groupsArray = groupsRaw.split(',').map(g => g.trim()).filter(g => g.length > 0);
  if (groupsArray.length === 0) groupsArray = ["*"];

  const emailKey = encodeEmail(email);

  btnSave.innerText = "ĐANG XỬ LÝ...";
  btnSave.disabled = true;

  try {
    if (password) {
      if (password.length < 6) {
        showToast("Mật khẩu phải có ít nhất 6 ký tự!", "error");
        btnSave.innerText = "TẠO TÀI KHOẢN & LƯU QUYỀN";
        btnSave.disabled = false;
        return;
      }

      const authApiUrl = `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${firebaseConfig.apiKey}`;
      const response = await fetch(authApiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: email,
          password: password,
          returnSecureToken: false
        })
      });

      const authResult = await response.json();

      if (authResult.error) {
        if (authResult.error.message === "EMAIL_EXISTS") {
          console.log("Email đã tồn tại trên Auth, tiếp tục cập nhật phân quyền...");
        } else {
          throw new Error("Lỗi Firebase Auth: " + authResult.error.message);
        }
      }
    }

    await db.ref("users_permission/" + emailKey).set({
      allowed_groups: groupsArray,
      updated_at: Date.now()
    });

    showToast(`Thao tác thành công cho tài khoản ${email}!`, "success");
    document.getElementById("permUserEmail").value = "";
    document.getElementById("permUserPassword").value = "";
    document.getElementById("permGroups").value = "";
    loadUserPermissionsList();

  } catch (err) {
    showToast("Lỗi: " + err.message, "error");
  } finally {
    btnSave.innerText = "TẠO TÀI KHOẢN & LƯU QUYỀN";
    btnSave.disabled = false;
  }
}

function deleteUserPermission(emailKey, email) {
  if (!isAdminUser()) return;
  if (confirm(`Xóa phân quyền của tài khoản "${email}"?`)) {
    db.ref("users_permission/" + emailKey).remove()
      .then(() => {
        showToast(`Đã xóa phân quyền của ${email}`, "success");
        loadUserPermissionsList();
      })
      .catch(err => showToast("Lỗi khi xóa: " + err.message, "error"));
  }
}

function viewHourlyLog(macAddress) {
  const container = document.getElementById("logContainer");
  container.innerHTML = `<div style="text-align:center; color:var(--text-muted); padding: 10px;">Đang tải nhật ký...</div>`;
  document.getElementById("currentLogMac").value = macAddress;

  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const todayStr = `${year}-${month}-${day}`;
  document.getElementById("logDateFilter").value = todayStr;

  document.getElementById("logModal").style.display = "flex";

  db.ref("logs/" + macAddress).limitToLast(500).once("value", (snapshot) => {
    let logs = snapshot.val();
    if (!logs) {
      cachedRawLogs = [];
      currentFilteredLogs = [];
      container.innerHTML = `<div style="text-align:center; color:var(--text-muted); padding: 10px;">Chưa có nhật ký log cho thiết bị này.</div>`;
      document.getElementById("logCountBadge").innerText = "Hiển thị: 0 bản ghi";
      return;
    }

    cachedRawLogs = [];
    for (let k in logs) {
      cachedRawLogs.push(logs[k]);
    }
    cachedRawLogs.sort((a, b) => b.timestamp - a.timestamp);

    filterLogsByDate();
  });
}

function displayLogItems() {
  const container = document.getElementById("logContainer");
  if (currentFilteredLogs.length === 0) {
    container.innerHTML = `<div style="text-align:center; color:var(--text-muted); padding: 10px;">Không tìm thấy bản ghi nhật ký phù hợp.</div>`;
    document.getElementById("logCountBadge").innerText = "Hiển thị: 0 bản ghi";
    return;
  }

  const logsToDisplay = currentFilteredLogs.slice(0, currentLogLimit);

  let html = "";
  logsToDisplay.forEach(item => {
    let dateObj = new Date(item.timestamp);
    let dateStr = dateObj.toLocaleString("vi-VN");

    let inVal = item.hourly_in ?? item.input_count ?? item.in ?? 0;
    let outVal = item.hourly_out ?? item.output_count ?? item.out ?? 0;
    let ratioVal = item.ratio ?? 0;

    let isErr = (inVal > 0) && (ratioVal < 1.95 || ratioVal > 2.05);
    let ratioColor = isErr ? "color: var(--accent-red); font-weight:bold;" : "color: var(--accent-green);";

    let logTemp = (item.temperature !== undefined) ? `${parseFloat(item.temperature).toFixed(1)}°C` : ((item.temp !== undefined) ? `${parseFloat(item.temp).toFixed(1)}°C` : "--");
    let logVolt = (item.voltage !== undefined) ? `${parseFloat(item.voltage).toFixed(2)}V` : ((item.vcc !== undefined) ? `${parseFloat(item.vcc).toFixed(2)}V` : "--");

    html += `<div class="log-item">
      <div><i class="fa-regular fa-clock" style="color:var(--text-muted)"></i> ${dateStr}</div>
      <div>IN: <b>${inVal}</b> | OUT: <b>${outVal}</b> | Ratio: <span style="${ratioColor}">${ratioVal}x</span></div>
      <div style="color: var(--accent-orange);"><i class="fa-solid fa-temperature-half"></i> ${logTemp}</div>
      <div style="color: var(--accent-yellow);"><i class="fa-solid fa-bolt"></i> ${logVolt}</div>
    </div>`;
  });

  container.innerHTML = html;
  document.getElementById("logCountBadge").innerText = `Hiển thị: ${logsToDisplay.length} / ${currentFilteredLogs.length} bản ghi`;
}

function handleLogScroll(e) {
  const container = e.target;
  if (container.scrollTop + container.clientHeight >= container.scrollHeight - 20) {
    if (currentLogLimit < currentFilteredLogs.length) {
      currentLogLimit += 50;
      displayLogItems();
    }
  }
}

function filterLogsByDate() {
  const selectedDateVal = document.getElementById("logDateFilter").value;
  currentLogLimit = 50;

  if (!selectedDateVal) {
    currentFilteredLogs = [...cachedRawLogs];
  } else {
    currentFilteredLogs = cachedRawLogs.filter(item => {
      let itemDate = new Date(item.timestamp);
      let year = itemDate.getFullYear();
      let month = String(itemDate.getMonth() + 1).padStart(2, '0');
      let day = String(itemDate.getDate()).padStart(2, '0');
      let itemDateStr = `${year}-${month}-${day}`;
      return itemDateStr === selectedDateVal;
    });
  }

  displayLogItems();
}

function resetLogDateFilter() {
  document.getElementById("logDateFilter").value = "";
  currentLogLimit = 50;
  currentFilteredLogs = [...cachedRawLogs];
  displayLogItems();
}

function closeModal(modalId) { document.getElementById(modalId).style.display = "none"; }

function saveDeviceChanges() {
  if (!isAdminUser()) return;

  const deviceId = document.getElementById("editDeviceId").value;
  const newCustomName = document.getElementById("editDeviceName").value.trim();
  const newGroup = document.getElementById("editGroupName").value.trim() || "Chưa Phân Nhóm";

  db.ref("devices/" + deviceId).update({ custom_name: newCustomName, group: newGroup })
    .then(() => { showToast("Cập nhật thành công!", "success"); closeModal("editModal"); })
    .catch(err => showToast("Lỗi khi lưu: " + err.message, "error"));
}

function deleteDevice(deviceId, deviceName) {
  if (!isAdminUser()) return;
  if (confirm(`Xóa thiết bị "${deviceName}"?`)) {
    db.ref("devices/" + deviceId).remove()
      .then(() => showToast(`Đã xóa "${deviceName}"!`, "success"))
      .catch(err => showToast("Lỗi khi xóa: " + err.message, "error"));
  }
}
