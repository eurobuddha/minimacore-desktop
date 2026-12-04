"use strict";
// Style names and sealed trait values are the edition's original catalogue names.
const roomMessages = {
  "The Generator — 19 on-chain SVG style packs":["生成器 — 19 种链上 SVG 风格", "Генератор — 19 наборов стилей SVG в блокчейне", "Генератор — 19 наборів стилів SVG у блокчейні"],
  "Deterministic: the seed and style reproduce every plate byte-for-byte — the same design mints identically in the MiniDapp.":["种子和风格可逐字节重现每幅作品。在 MiniDapp 中铸造时，相同设计会得到相同结果。", "Сид и стиль воспроизводят каждую работу байт в байт. Тот же дизайн создаётся в MiniDapp без изменений.", "Сід і стиль відтворюють кожну роботу байт у байт. Той самий дизайн створюється в MiniDapp без змін."],
  "Photo loaded — every plate derives from its cartoon. The original never leaves this device.":["照片已加载 — 每幅作品都基于其卡通图像生成。原图保留在设备上。", "Фото загружено — каждая работа основана на его рисованной версии. Оригинал остаётся на устройстве.", "Фото завантажено — кожна робота ґрунтується на його мальованій версії. Оригінал залишається на пристрої."],
  "Pick a photo: it is cartoonized on-device (48px, 8 flat colors) and becomes the base for every plate. Without one the pack draws a placeholder bust that never mints.":["选择照片，在此设备上创建系列。原图保留在设备上。占位图无法铸造。", "Выберите фото для создания коллекции на этом устройстве. Оригинал остаётся на устройстве. Заглушку нельзя выпустить как NFT.", "Виберіть фото для створення колекції на цьому пристрої. Оригінал залишається на пристрої. Заповнювач не можна випустити як NFT."],
  "Change photo":["更换照片", "Сменить фото", "Змінити фото"],
  "Collection seed — same seed, same art, forever":["系列种子 — 相同种子，始终生成相同艺术", "Сид коллекции — тот же сид, то же искусство, навсегда", "Сід колекції — той самий сід, те саме мистецтво, назавжди"],
  "Trait pool & rarity":["特征池与稀有度", "Набор признаков и редкость", "Набір ознак і рідкісність"],
  "🎲 Rarity":["🎲 稀有度", "🎲 Редкость", "🎲 Рідкісність"],
  "🎲 Traits":["🎲 特征", "🎲 Признаки", "🎲 Ознаки"],
  "Tap a plate for its traits and rarity.":["点按作品，查看其特征和稀有度。", "Нажмите на работу, чтобы увидеть её признаки и редкость.", "Натисніть на роботу, щоб побачити її ознаки та рідкісність."],
  "Clear":["清除", "Очистить", "Очистити"],
  "Plate":["图版", "Лист", "Аркуш"],
  "raw":["原始", "исходных", "вихідних"],
  "rarity score":["稀有度评分", "оценка редкости", "оцінка рідкісності"],
  "plates":["张图版", "листов", "аркушів"],
  "{on}/{total} on":["{on}/{total} 已启用", "{on}/{total} вкл.", "{on}/{total} увімкн."],
  "trait space: {count} distinct combinations":["特征空间：{count} 种不同组合", "Возможные сочетания признаков: {count}", "Можливі поєднання ознак: {count}"],
  "Generative studio":["生成工作室","Генеративная студия","Генеративна студія"],"Back":["返回","Назад","Назад"],
  "Style packs":["风格包","Наборы стилей","Набори стилів"],"Proof sheet":["预览页","Пробный лист","Пробний аркуш"],
  "Editions":["版数","Тираж","Наклад"],"Generate":["生成","Создать","Створити"],
  "Send to collection wizard":["发送到合集向导","Передать в мастер коллекций","Передати до майстра колекцій"],
  "Collection seed":["合集种子","Зерно коллекции","Зерно колекції"],"Photo Cartoon":["卡通照片","Мультфото","Мультфото"],
  "Random seed":["随机种子","Случайное зерно","Випадкове зерно"],"Rarity and traits":["稀有度与特征","Редкость и признаки","Рідкісність та ознаки"],
  "Shuffle rarity":["随机稀有度","Перемешать редкость","Перемішати рідкісність"],"Shuffle traits":["随机特征","Перемешать признаки","Перемішати ознаки"],
  "Reset":["重置","Сбросить","Скинути"],"Choose photo":["选择照片","Выбрать фото","Вибрати фото"],"+ choose photo":["选择照片","Выбрать фото","Вибрати фото"],
  "Clear photo":["清除照片","Убрать фото","Прибрати фото"],"Largest plate":["最大图版","Крупнейшая иллюстрация","Найбільша ілюстрація"],
  "Choose a photo to use these editions":["请先选择照片","Сначала выберите фото","Спершу виберіть фото"],
  "Download SVG":["下载 SVG","Скачать SVG","Завантажити SVG"],"Close":["关闭","Закрыть","Закрити"],"Cancel":["取消","Отмена","Скасувати"],
  "Longest edge in pixels":["长边像素数","Длинная сторона в пикселях","Довша сторона в пікселях"],"Text":["文字","Текст","Текст"],
  "Import":["导入","Импорт","Імпорт"],"Transform":["变换","Преобразование","Перетворення"],"Effects":["效果","Эффекты","Ефекти"],
  "Effect":["效果","Эффект","Ефект"],"Presets":["预设","Наборы","Набори"],"Adjust":["调整","Настройки","Налаштування"],
  "Post FX":["后期效果","Постобработка","Постобробка"],"Annotate":["标注","Подписи","Підписи"],"Save":["保存","Сохранить","Зберегти"],
  "Download PNG":["下载 PNG","Скачать PNG","Завантажити PNG"],"Download JPG":["下载 JPG","Скачать JPG","Завантажити JPG"],
  "Send to NFT mint →":["用于 NFT 铸造 →","Передать мастеру NFT →","Передати майстру NFT →"],
  "Send to Photo Cartoon →":["发送到卡通照片 →","Передать в Мультфото →","Передати до Мультфото →"],
  "Crop":["裁剪","Обрезать","Обрізати"],"Flip H":["水平翻转","По горизонтали","По горизонталі"],"Flip V":["垂直翻转","По вертикали","По вертикалі"],
  "Erase":["擦除","Стереть","Стерти"],"Resize":["调整尺寸","Размер","Розмір"],"Bubble":["气泡","Облачко","Хмаринка"],
  "Undo":["撤销","Отменить","Скасувати"],"Redo":["重做","Повторить","Повторити"],"Fit":["适应画布","Вписать","Вмістити"],
  "no image loaded":["未载入图像","Изображение не загружено","Зображення не завантажено"],"cartoonizing…":["卡通化中…","Обработка фото…","Обробка фото…"],
  "AI engine unavailable — direct trace used":["AI 引擎不可用，已直接描摹","ИИ недоступен, выполнена прямая трассировка","ШІ недоступний, виконано пряме трасування"],
  "photo traced on-device":["已在本机描摹照片","Фото векторизовано на устройстве","Фото векторизовано на пристрої"],
  "photo AI-cartoonized on-device":["已在本机生成卡通图像","Мультфото создано на устройстве","Мультфото створено на пристрої"],
  "Choose the download link above the studio":["请点击工作室上方的下载链接","Нажмите ссылку над студией для загрузки","Натисніть посилання над студією для завантаження"],
  "WebGL2 is unavailable on this device.":["此设备无法使用 WebGL2。","На этом устройстве недоступен WebGL2.","На цьому пристрої недоступний WebGL2."],
  "rarity shuffled":["已打乱稀有度","Редкость перемешана","Рідкісність перемішано"],"trait pool shuffled":["已打乱特征","Признаки перемешаны","Ознаки перемішано"],
  "weights reset to defaults":["已恢复默认权重","Веса сброшены","Ваги скинуто"]
};
function roomText(key, language) {
  const index = ["zh","ru","uk"].indexOf(language);
  return index >= 0 && Object.hasOwn(roomMessages, key) ? roomMessages[key][index] : key;
}
function roomTranslate(language) {
  if (!Object.hasOwn({zh:1,ru:1,uk:1}, language)) return;
  function translate(node) {
    if (node.nodeType === 3) {
      if (node.parentElement?.closest("script,style,.filtr-ann,.style-label,.variant-row,.trait-table,#art-insp-title")) return;
      const key = node.data.trim(), value = roomText(key, language);
      if (value !== key) node.data = node.data.replace(key, value);
    } else if (node.nodeType === 1 && !node.matches("script,style")) {
      for (const attr of ["title","aria-label"]) if (node.hasAttribute(attr)) node.setAttribute(attr,roomText(node.getAttribute(attr),language));
      for (const child of node.childNodes) translate(child);
    }
  }
  translate(document.body);
  new MutationObserver(records => records.forEach(record => {
    if (record.type === "characterData") translate(record.target); else for (const node of record.addedNodes) translate(node);
  })).observe(document.body, {subtree:true,childList:true,characterData:true});
}
