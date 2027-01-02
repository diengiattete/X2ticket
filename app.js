const ADMIN_EMAIL = "trung@fun.io";
const CMD_HISTORY_KEY = "fc_command_history_v1";
const MAX_CMD_HISTORY = 30;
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
let groupDeviceCounts = {};
let totalGroupedDevicesCount = 0;
let cachedUserPermissions = null;
let lastPermRenderSignature = "";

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

function getCommandHistory() {
  try {
    const raw = localStorage.getItem(CMD_HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

function recordCommandHistory(actionType, targetLabel, detail) {
  const history = getCommandHistory();
  history.unshift({
    ts: Date.now(),
    action: actionType,
    target: targetLabel,
    detail: detail || "",
    by: currentUser ? currentUser.email : "admin"
  });
  const trimmed = history.slice(0, MAX_CMD_HISTORY);
  try {
    localStorage.setItem(CMD_HISTORY_KEY, JSON.stringify(trimmed));
  } catch (e) {}
  renderCommandHistory();
}

function clearCommandHistory() {
  localStorage.removeItem(CMD_HISTORY_KEY);
  renderCommandHistory();
  showToast("Đã xóa lịch sử thao tác.", "success");
}

function renderCommandHistory() {
  const el = document.getElementById("commandHistoryList");
  if (!el) return;
  const history = getCommandHistory();
  if (history.length === 0) {
    el.innerHTML = `<div style="text-align:center; color:var(--text-muted); padding:8px;">Chưa có thao tác nào được ghi nhận.</div>`;
    return;
  }
  el.innerHTML = history.map(item => {
    const timeStr = new Date(item.ts).toLocaleString("vi-VN", {
      day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit"
    });
    const tagClass = item.action === "restart" ? "restart" : (item.action === "update" ? "update" : "group");
    return `
      <div class="cmd-history-item">
        <div>
          <span class="cmd-tag ${tagClass}">${item.action}</span>
          <b style="margin-left:4px;">${item.target}</b>
          ${item.detail ? `<span style="color:var(--text-muted);"> — ${item.detail}</span>` : ""}
        </div>
        <span style="color:var(--text-muted); font-size:10px;">${timeStr}</span>
      </div>
    `;
  }).join("");
}

function computeGroupDeviceCounts(data) {
  const counts = {};
  let total = 0;
  if (data) {
    for (let id in data) {
      const dev = data[id];
      if (!dev || isExcludedDevice(id, dev)) continue;
      if (isExplicitlyGrouped(dev)) {
        const g = String(dev.group).trim();
        counts[g] = (counts[g] || 0) + 1;
        total++;
      }
    }
  }
  groupDeviceCounts = counts;
  totalGroupedDevicesCount = total;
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
  const devName = (globalDeviceData && globalDeviceData[deviceId] && globalDeviceData[deviceId].custom_name) || deviceId;
  db.ref("devices/" + deviceId).update({ group: groupName })
    .then(() => {
      recordCommandHistory("group", devName, `Gán nhóm → ${groupName}`);
      showToast(`Đã gán thiết bị vào nhóm "${groupName}"`, "success");
    })
    .catch(err => showToast("Lỗi khi gán nhóm: " + err.message, "error"));
}

function renderUnassignedSectionInModal() {
  const listEl = document.getElementById("unassignedDevicesList");
  const badgeEl = document.getElementById("unassignedBadgeCount");
  const modalCountEl = document.getElementById("modalUnassignedCount");
  if (!listEl) return;

  if (!globalDeviceData) {
    if (badgeEl) badgeEl.innerText = "0";
    if (modalCountEl) modalCountEl.innerText = "0";
    listEl.innerHTML = `<div style="text-align:center; color:var(--text-muted); padding:10px;">Không có thiết bị nào.</div>`;
    return;
  }

  const unassigned = [];
  for (let id in globalDeviceData) {
    const dev = globalDeviceData[id];
    if (!dev || isExcludedDevice(id, dev)) continue;
    if (!isExplicitlyGrouped(dev)) {
      unassigned.push({ id, dev });
    }
  }

  unassigned.sort((a, b) => {
    const nameA = a.dev.custom_name || a.id;
    const nameB = b.dev.custom_name || b.id;
    return nameA.localeCompare(nameB, 'vi', { sensitivity: 'base' });
  });

  if (badgeEl) badgeEl.innerText = String(unassigned.length);
  if (modalCountEl) modalCountEl.innerText = String(unassigned.length);

  if (unassigned.length === 0) {
    listEl.innerHTML = `<div style="text-align:center; color:var(--text-muted); padding:10px;">Tất cả thiết bị đã được phân nhóm.</div>`;
    return;
  }

  listEl.innerHTML = unassigned.map(({ id, dev }) => {
    const name = dev.custom_name || "Chưa đặt tên";
    const wan = getDeviceWanIp(dev) || "--";
    const mac = dev.mac || id;
    const suggestions = getSuggestedGroupsForDevice(dev);
    const safeName = (dev.custom_name || "").replace(/'/g, "\\'");

    const suggestHtml = suggestions.length > 0
      ? suggestions.map(g => {
          const safeG = g.replace(/'/g, "\\'");
          return `<span class="suggest-chip"><i class="fa-solid fa-lightbulb"></i> <b>${g}</b> <button type="button" class="btn-apply-suggest" onclick="applySuggestedGroup('${id}', '${safeG}')">Áp dụng</button></span>`;
        }).join("")
      : `<span style="color:var(--text-muted); font-size:11px;">Không có gợi ý IP WAN</span>`;

    return `
      <div class="unassigned-item">
        <div class="unassigned-meta">
          <div><b>${name}</b> <span style="color:var(--accent-blue); font-family:monospace; font-size:11px;">(${id})</span></div>
          <div class="unassigned-sub">WAN: ${wan} | MAC: ${mac}</div>
          <div class="suggest-box" style="margin-top:3px;">${suggestHtml}</div>
        </div>
        <div class="action-group">
          <button type="button" class="btn-edit" onclick="openEditModal('${id}', '${safeName}', '')"><i class="fa-solid fa-pen"></i> Sửa</button>
          <button type="button" class="btn-delete" onclick="deleteDevice('${id}', '${name}')"><i class="fa-solid fa-trash-can"></i> Xóa</button>
        </div>
      </div>
    `;
  }).join("");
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

    btnUsersPerm.style.display = isAdmin ? "inline-flex" : "none";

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
  const devName = (globalDeviceData && globalDeviceData[deviceId] && globalDeviceData[deviceId].custom_name) || deviceId;
  db.ref("devices/" + deviceId).update({
    command: commandVal,
    command_time: firebase.database.ServerValue.TIMESTAMP
  }).then(() => {
    recordCommandHistory(commandVal, devName, deviceId);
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
    computeGroupDeviceCounts(globalDeviceData);
    wanToGroupsMap = buildWanGroupsMap(globalDeviceData);
    computeLatestFirmwares(globalDeviceData);
    if (globalDeviceData) updateGroupDropdown(globalDeviceData);
    renderDevices();
    renderUnassignedSectionInModal();
    if (document.getElementById("usersModal").style.display === "flex") {
      renderUserPermissionsTable(cachedUserPermissions, false);
    }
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

function renderDevices() {
  const pcTbody = document.getElementById("pc-table-body");
  const mobileContainer = document.getElementById("mobile-cards-container");
  const filterValue = document.getElementById("groupFilter").value;
  const searchVal = (document.getElementById("deviceSearch")?.value || "").trim().toLowerCase();
  const isAdmin = isAdminUser();

  pcTbody.innerHTML = "";
  mobileContainer.innerHTML = "";

  if (!globalDeviceData) {
    updateKpiBar([], Date.now());
    const badgeEl = document.getElementById("unassignedBadgeCount");
    if (badgeEl) badgeEl.innerText = "0";
    pcTbody.innerHTML = `<tr><td colspan="8" style="text-align:center; color: var(--text-muted); padding:24px;">Chưa có thiết bị nào trong cơ sở dữ liệu.</td></tr>`;
    mobileContainer.innerHTML = `<div style="text-align:center; color: var(--text-muted); padding: 24px;">Chưa có thiết bị nào trong cơ sở dữ liệu.</div>`;
    return;
  }

  const now = Date.now();
  let groupedPermitted = [];
  let unassignedCount = 0;

  for (let id in globalDeviceData) {
    let dev = globalDeviceData[id];
    if (isExcludedDevice(id, dev)) continue;
    if (isExplicitlyGrouped(dev)) {
      let devGroup = String(dev.group).trim();
      if (isGroupAllowed(devGroup)) {
        groupedPermitted.push({ id, dev, devGroup });
      }
    } else {
      unassignedCount++;
    }
  }

  const badgeEl = document.getElementById("unassignedBadgeCount");
  if (badgeEl) badgeEl.innerText = String(unassignedCount);

  updateKpiBar(groupedPermitted, now);

  let totalCount = 0;
  let groupsMap = {};

  groupedPermitted.forEach(({ id, dev, devGroup }) => {
    if (filterValue !== "ALL" && devGroup !== filterValue) return;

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
      const hay = [
        id,
        dev.custom_name || "",
        dev.mac || "",
        dev.ip_wan || "",
        dev.ip || "",
        dev.ip_local || "",
        devGroup
      ].join(" ").toLowerCase();
      if (!hay.includes(searchVal)) return;
    }

    if (!groupsMap[devGroup]) {
      groupsMap[devGroup] = [];
    }
    groupsMap[devGroup].push({ id, dev });
    totalCount++;
  });

  if (totalCount === 0) {
    pcTbody.innerHTML = `<tr><td colspan="8" style="text-align:center; color: var(--text-muted); padding:24px;">Không tìm thấy thiết bị phù hợp.</td></tr>`;
    mobileContainer.innerHTML = `<div style="text-align:center; color: var(--text-muted); padding: 24px;">Không tìm thấy thiết bị phù hợp.</div>`;
    return;
  }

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
        let id = item.id;
        let dev = item.dev;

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

        let safeCustomName = (dev.custom_name || "").replace(/'/g, "\\'");
        let actionTd = `
          <div class="action-group">
            ${isGateway && isAdmin ? `<button class="btn-restart" onclick="restartSpecificMaster('${id}', '${safeCustomName}')"><i class="fa-solid fa-power-off"></i> Restart</button>` : ''}
            ${!isGateway ? `<button class="btn-log" onclick="viewHourlyLog('${id}')"><i class="fa-solid fa-clock-rotate-left"></i> Nhật Ký</button>` : ''}
            ${isAdmin ? `
              <button class="btn-edit" onclick="openEditModal('${id}', '${safeCustomName}', '${devGroup}')"><i class="fa-solid fa-pen"></i> Sửa</button>
              <button class="btn-delete" onclick="deleteDevice('${id}', '${customName}')"><i class="fa-solid fa-trash-can"></i> Xóa</button>
            ` : ''}
          </div>
        `;

        let isMenuOpen = openMobileMenus[id] ? "active" : "";
        let cardBgStyle = openMobileMenus[id] ? "background: rgba(56, 189, 248, 0.08);" : "";
        let rowAlertClass = hasAlert ? "row-alert" : "";
        let cardAlertClass = hasAlert ? "card-alert" : "";

        pcTbody.innerHTML += `
          <tr class="${rowAlertClass}">
            <td>${statusHTML}</td>
            <td>
              <div class="device-name-container">
                ${topCodeHtml}
                <span class="device-custom-name">${customName}</span>
              </div>
            </td>
            <td><span class="badge-group">${devGroup}</span></td>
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

        mobileGroupHTML += `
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
  renderUnassignedSectionInModal();
  renderCommandHistory();
}

function renderUserPermissionsTable(data, forceRender = false) {
  const tbody = document.getElementById("userPermTableBody");
  if (!tbody) return;

  if (!data) {
    const emptySig = "__EMPTY__";
    if (!forceRender && lastPermRenderSignature === emptySig) return;
    lastPermRenderSignature = emptySig;
    tbody.innerHTML = `<tr><td colspan="3" style="text-align:center; color:var(--text-muted);">Chưa có phân quyền nào.</td></tr>`;
    return;
  }

  const relevantCounts = {};
  for (let emailKey in data) {
    const arr = (data[emailKey] && data[emailKey].allowed_groups) || [];
    arr.forEach(g => {
      const gTrim = String(g).trim();
      relevantCounts[gTrim] = gTrim === "*" ? totalGroupedDevicesCount : (groupDeviceCounts[gTrim] || 0);
    });
  }

  const signature = JSON.stringify({ perms: data, counts: relevantCounts });
  if (!forceRender && lastPermRenderSignature === signature) return;
  lastPermRenderSignature = signature;

  let html = "";
  for (let emailKey in data) {
    let originalEmail = decodeEmail(emailKey);
    let groupsArr = data[emailKey].allowed_groups || [];
    let groupsBadgesHtml = groupsArr.map(g => {
      const gTrim = String(g).trim();
      const cnt = relevantCounts[gTrim] ?? 0;
      return `<span class="badge-group">${gTrim}<span class="badge-group-count">(${cnt})</span></span>`;
    }).join("");

    html += `<tr>
      <td><b>${originalEmail}</b></td>
      <td>${groupsBadgesHtml}</td>
      <td style="text-align:right;">
        <button class="btn-delete" style="padding:2px 6px;" onclick="deleteUserPermission('${emailKey}', '${originalEmail}')"><i class="fa-solid fa-trash"></i></button>
      </td>
    </tr>`;
  }
  tbody.innerHTML = html;
}

function loadUserPermissionsList(forceRender = false) {
  const tbody = document.getElementById("userPermTableBody");
  if (!tbody) return;

  if (!cachedUserPermissions) {
    tbody.innerHTML = `<tr><td colspan="3" style="text-align:center; color:var(--text-muted);">Đang tải danh sách...</td></tr>`;
  } else {
    renderUserPermissionsTable(cachedUserPermissions, forceRender);
  }

  db.ref("users_permission").once("value", (snapshot) => {
    cachedUserPermissions = snapshot.val();
    renderUserPermissionsTable(cachedUserPermissions, forceRender);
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
    loadUserPermissionsList(true);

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
        loadUserPermissionsList(true);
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

function exportLogsToCsv() {
  if (!currentFilteredLogs || currentFilteredLogs.length === 0) {
    showToast("Không có dữ liệu nhật ký để xuất CSV.", "error");
    return;
  }

  const mac = document.getElementById("currentLogMac").value || "device";
  const dateFilter = document.getElementById("logDateFilter").value || "all";
  const header = ["ThoiGian", "IN", "OUT", "Ratio", "NhietDo_C", "DienAp_V"];

  const rows = currentFilteredLogs.map(item => {
    const timeStr = new Date(item.timestamp).toLocaleString("vi-VN");
    const inVal = item.hourly_in ?? item.input_count ?? item.in ?? 0;
    const outVal = item.hourly_out ?? item.output_count ?? item.out ?? 0;
    const ratioVal = item.ratio ?? 0;
    const tempVal = item.temperature ?? item.temp ?? "";
    const voltVal = item.voltage ?? item.vcc ?? "";
    return [timeStr, inVal, outVal, ratioVal, tempVal, voltVal]
      .map(v => `"${String(v).replace(/"/g, '""')}"`)
      .join(",");
  });

  const csvContent = "\uFEFF" + [header.join(","), ...rows].join("\n");
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `log_${mac}_${dateFilter}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
  showToast(`Đã xuất ${currentFilteredLogs.length} bản ghi ra CSV.`, "success");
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
  const oldGroup = (globalDeviceData && globalDeviceData[deviceId] && globalDeviceData[deviceId].group) || "Chưa Phân Nhóm";

  db.ref("devices/" + deviceId).update({ custom_name: newCustomName, group: newGroup })
    .then(() => {
      const label = newCustomName || deviceId;
      recordCommandHistory("group", label, oldGroup !== newGroup ? `${oldGroup} → ${newGroup}` : "Cập nhật tên trạm");
      showToast("Cập nhật thành công!", "success");
      closeModal("editModal");
    })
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