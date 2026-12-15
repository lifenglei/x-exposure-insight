(function () {
  'use strict';
  const $ = function (id) { return document.getElementById(id); };
  const status = $('status');

  function setStatus(text) {
    status.textContent = text;
  }

  function activeTab(callback) {
    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
      callback(tabs && tabs[0]);
    });
  }

  chrome.storage.local.get(['xh_imp_settings'], function (result) {
    const s = result.xh_imp_settings || {};
    $('debug').checked = s.debug !== false;
    $('approx').checked = s.approx !== false;
  });

  function saveSettings() {
    chrome.storage.local.set({
      xh_imp_settings: { debug: $('debug').checked, approx: $('approx').checked }
    });
  }

  $('debug').addEventListener('change', saveSettings);
  $('approx').addEventListener('change', saveSettings);

  $('copy').addEventListener('click', function () {
    activeTab(function (tab) {
      if (!tab) { setStatus('未找到当前标签页'); return; }
      chrome.tabs.sendMessage(tab.id, { type: 'xh_diag' }, function (response) {
        if (chrome.runtime.lastError || !response || !response.ok) {
          setStatus('请打开 x.com 页面后重试');
          return;
        }
        const text = JSON.stringify(response, null, 2);
        navigator.clipboard.writeText(text).then(function () {
          setStatus('已复制，可粘贴给助手分析');
        }, function () {
          setStatus('复制失败，请在控制台查看');
          console.log(text);
        });
      });
    });
  });

  $('reload').addEventListener('click', function () {
    activeTab(function (tab) {
      if (tab) chrome.tabs.reload(tab.id);
    });
  });

  $('clear').addEventListener('click', function () {
    activeTab(function (tab) {
      if (!tab) { setStatus('未找到当前标签页'); return; }
      chrome.tabs.sendMessage(tab.id, { type: 'xh_clear' }, function () {
        setStatus('已清空本地采样数据');
      });
    });
  });
})();
