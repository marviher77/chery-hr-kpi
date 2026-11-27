(function () {
  var status = document.getElementById('boot-status');
  var help = document.getElementById('boot-help');
  var entry = document.getElementById('app-entry');
  if (!status || !help || !entry) return;

  function show(message) {
    if (!help.hidden) return;
    status.textContent = message;
    help.hidden = false;
  }

  if (!('noModule' in entry)) {
    show('Для запуска HR KPI откройте страницу в современном браузере.');
    return;
  }
  var timer = window.setTimeout(function () {
    show('HR KPI не завершил запуск. Проверьте подключение и обновите страницу.');
  }, 16000);
  entry.addEventListener('error', function () {
    window.clearTimeout(timer);
    show('Браузер не смог загрузить файлы HR KPI.');
  });
}());
