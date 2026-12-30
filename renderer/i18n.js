(function () {
    'use strict';

    const STORAGE_KEY = 'lang';

    const dict = {
        en: {
            langToggle: 'UKR',
            providerLabel: 'Provider',
            addDrive: 'Add drive',
            removeLast: 'Remove last',
            upload: 'Upload',
            duplicates: 'Duplicates',
            drivesTitle: 'Drives',
            itemsTitle: 'Items',
            nameColumn: 'Name',
            typeColumn: 'Type',
            modifiedColumn: 'Modified',
            sizeColumn: 'Size',
            navBackTitle: 'Back',
            navForwardTitle: 'Forward',
            searchPlaceholder: 'Search in folder...',
            allDrives: 'All drives',
            connected: 'Connected',
            notConnected: 'Not connected',
            connect: 'Connect',
            disconnect: 'Disconnect',
            cancel: 'Cancel',
            ok: 'OK',
            apply: 'Apply',
            order: 'Order',
            ascending: 'Ascending',
            descending: 'Descending',
            loading: 'Loading...',
            ready: 'Ready',
            error: 'Error',
            apiUnavailable: 'API unavailable',
            drivesLoaded: 'Drives loaded',
            empty: 'Empty',
            noMatches: 'No matches',
            remove: 'Remove',
            driveAliasTitle: 'Drive alias (empty = default)',
            notEnoughSpace: 'Not enough space on this drive. Use distributed upload?',
            notEnoughSpaceAnywhere: 'Not enough space across all drives for this file.',
            disksUnavailable: 'Not available now (not connected or not responding): {0}',
            notEnoughSpaceWithReplica: 'Not enough space on this drive. Upload distributed with replica (fault-tolerant)?',
            notEnoughSpaceNoReplica: 'Not enough space on this drive. Upload distributed without replica (no fault tolerance)?',
            distributedUploadChoice: 'Not enough space on this drive.\nChoose distributed upload mode:\n  1 — Without replica (less space, no fault tolerance)\n  2 — With replica (2× space, fault-tolerant)\nEnter 1 or 2:',
            uploadingDistributed: 'Uploading (distributed)...',
            uploadingPart: 'Uploading (distributed) {2}: part {0} of {1}',
            canceled: 'Canceled',
            uploadFailed: 'Upload failed',
            selectDriveFirst: 'Select a drive first',
            selectSpecificDrive: 'Select a specific drive (not All drives)',

            brandSubtitle: 'Multi-cloud file browser',

            // common bits
            root: 'Root',
            free: 'free',
            here: 'here',

            // auth
            authCompleted: 'Authentication completed',

            // rename op
            renaming: 'Renaming...',

            // === Added: dialogs/menus/operations ===
            downloading: 'Downloading...',
            download: 'Download',
            downloadFolder: 'Download folder (.zip)',
            downloadFailed: 'Download failed',
            preparingZip: 'Preparing .zip...',
            folderZipInfo: 'Folder "{0}" will be downloaded as a .zip file. Continue?',
            opening: 'Opening...',
            opened: 'Opened',
            openingBrowser: 'Opening browser...',
            disconnecting: 'Disconnecting...',
            uploading: 'Uploading...',
            dragPreparing: 'Getting "{0}" ready to drag… Drag it again once it is ready.',
            dragReady: '"{0}" is ready: drag it again.',
            dragExportNotSupported: 'This file type cannot be exported, so it cannot be dragged.',
            preparingDragOf: 'Getting ready to drag: {0}',
            readyToDragOf: 'Ready to drag: {0}',
            cancelRequested: 'Cancel requested',

            // Context menu
            copyName: 'Copy name',
            copyNames: 'Copy names',
            copyLink: 'Copy link',
            rename: 'Rename',
            delete: 'Delete',

            // Rename + validation
            newNameTitle: 'New name',
            renameFailed: 'Rename failed',
            renamePartly: 'Renamed, but some copies of this file on other disks kept the old name. Rename it again to fix that.',
            renameSingleOnly: 'Select a single item to rename',
            unsupportedItem: 'Unsupported item',
            noDriveSelected: 'No drive selected',

            // Delete
            deleting: 'Deleting...',
            deleteFailed: 'Delete failed',
            movedToTrash: 'Moved to the trash of its cloud: {0}',
            confirmDelete: 'Delete "{0}"? It goes to the trash of its cloud, where it can be restored.',
            confirmDeleteDistributed: 'Delete distributed file "{0}"? All its parts go to the trash of their clouds. To get the file back, restore its parts and manifests in every cloud.',
            confirmRemoveDisk: 'Remove disk "{0}"? Its account will be disconnected from Cloudly; files in the cloud are not touched. Distributed files with parts on this disk will not open without it.',

            // Duplicates
            duplicatesTitle: 'Duplicates',
            duplicatesHint: 'Review possible duplicates. You can delete copies leaving at least one.',
            noDuplicates: 'No duplicates found',
            duplicatesFailed: 'Duplicate scan failed',
            duplicatesScanTitle: 'Find duplicates',
            duplicatesScanMsg: 'Choose scan mode:',
            scanQuick: 'Quick (name + size)',
            scanDeep: 'Deep (hash; slower)',
            scanningDuplicates: 'Scanning duplicates...',
            scanDone: 'Duplicate search finished',
            scanningDeep: 'Deep scan...',
            modeLabel: 'Mode: {0}',
            deleteThisCopy: 'Delete this copy',
            keepOneCopy: 'You must keep at least one copy',
            deleteConfirm: 'Delete this copy?\nDisk: {0}\nPath: {1}\nIt goes to the trash of its cloud.',
            close: 'Close',

            // Misc UI strings still present in DOM/attributes
            uiReady: 'UI ready',
            working: 'Working...',
            transfer: 'Transfer',
            select: 'Select',
            expandDrives: 'Expand drives',
            collapseDrives: 'Collapse drives',
            switchLanguage: 'Switch language',
            uploadToSelectedDrive: 'Upload to selected drive',
            findDuplicatesAcrossDrives: 'Find duplicate files across drives',

            // Errors
            providerNotConnected: 'This drive is not connected. Connect it first.',
            signInLost: 'The sign-in of this drive no longer works: it expired or was revoked. Connect the drive again.',
            diskNotConnected: 'The drive "{0}" is not connected.',
            diskSignInLost: 'The sign-in of the drive "{0}" no longer works: it expired or was revoked. Connect the drive again.',
            connectionLost: 'The connection to the cloud was lost: no data moved for too long. Check the internet connection and try again.',
            fileChangedDuringUpload: 'The file changed while it was being uploaded, so it was not saved. Upload it again once it is no longer changing.',
            cannotReplaceFile: 'Could not replace "{0}": it is open in another program or read-only. It was left as it was. Close it and try again, or save under another name.',
            localDiskFull: 'There is not enough space on this computer\'s disk. Free some space or choose another place.',
            localNoAccess: 'Cloudly may not write there. Choose another folder.',
            diskBusy: 'A transfer is running. Cancel it or wait until it ends, then remove the disk.',
            diskNotFound: 'This disk is no longer in Cloudly.',

            // item types
            type_file: 'File',
            type_folder: 'Folder',
            type_disk: 'Drive',

            // progress/scan
            scan_scanningFiles: 'Scanning files',
            scan_scanningFilesN: 'Scanning files ({0}/{1})',
            scan_findingCandidates: 'Finding candidates',
            scan_hashing: 'Hashing {0}',

            // transfer
            downloaded: 'Downloaded',
            uploaded: 'Uploaded',
            uploadedDistributed: 'Uploaded (distributed)',
            uploadedFiles: 'Files uploaded: {0}',
            uploadSomeFailed: 'Not uploaded ({0}):',
            dropOnlyLocalFiles: 'Only files and folders from File Explorer can be dropped here.',
            dropBusy: 'the file is open in another program',
            dropNoAccess: 'no access to the file',
            dropGone: 'the file is no longer there',
            dropLink: 'a link, skipped',
            dropNotAFile: 'not a file or a folder',
            dropNameReserved: 'named like a part of a distributed file: rename it first',
            nameReserved: 'Cloudly gives names like this to the parts and manifests of distributed files. Choose another name.',
            notAManifest: 'This file is named like a distributed file, but it is not one.',
            exportNotSupported: 'Google cannot turn this kind of file (a form, a shortcut, a site) into a file on the computer.',
            uploadOutcomeUnknown: 'The whole file was sent, but the cloud\'s answer was lost, so it is not known whether the cloud saved it. Check the folder before you upload it again.',
            authChanged: 'The account of this disk was disconnected or signed in again during the transfer. Try again.',
            cloudGaveUp: 'The cloud did not take the file even after {0} tries. Try again later.',
            zipping: 'Zipping',
            adding: 'Adding',
            saved: 'Saved',
            reconstructing: 'Reconstructing',
            reconstructingChunk: 'Reconstructing {0} (chunk {1})',
            retryingIn: 'Sending "{1}" was interrupted. Trying again in {0} s…',
            retryingNow: 'Trying again to send "{0}"…',
        },
        uk: {
            langToggle: 'ENG',
            providerLabel: 'Провайдер',
            addDrive: 'Додати диск',
            removeLast: 'Видалити останній',
            upload: 'Завантажити',
            duplicates: 'Дублікати',
            drivesTitle: 'Диски',
            itemsTitle: 'Файли',
            nameColumn: 'Назва',
            typeColumn: 'Тип',
            modifiedColumn: 'Змінено',
            sizeColumn: 'Розмір',
            navBackTitle: 'Назад',
            navForwardTitle: 'Вперед',
            searchPlaceholder: 'Пошук у папці...',
            allDrives: 'Всі диски',
            connected: 'Підключено',
            notConnected: 'Не підключено',
            connect: 'Підключити',
            disconnect: 'Відключити',
            cancel: 'Скасувати',
            ok: 'Гаразд',
            apply: 'Застосувати',
            order: 'Порядок',
            ascending: 'За зростанням',
            descending: 'За спаданням',
            loading: 'Завантаження...',
            ready: 'Готово',
            error: 'Помилка',
            apiUnavailable: 'API недоступний',
            drivesLoaded: 'Диски завантажено',
            empty: 'Порожньо',
            noMatches: 'Збігів не знайдено',
            remove: 'Видалити',
            driveAliasTitle: 'Псевдонім диска (порожньо = за замовчуванням)',
            notEnoughSpace: 'На цьому диску недостатньо місця. Використати розподілене завантаження?',
            notEnoughSpaceAnywhere: 'Недостатньо місця на всіх дисках для цього файлу.',
            disksUnavailable: 'Зараз недоступні (не підключені або не відповідають): {0}',
            notEnoughSpaceWithReplica: 'На цьому диску недостатньо місця. Завантажити розподілено з реплікою (відмовостійко)?',
            notEnoughSpaceNoReplica: 'На цьому диску недостатньо місця. Завантажити розподілено без репліки (без відмовостійкості)?',
            distributedUploadChoice: 'На цьому диску недостатньо місця.\nОберіть режим розподіленого завантаження:\n  1 — Без репліки (менше місця, без відмовостійкості)\n  2 — З реплікою (2× місця, відмовостійкий)\nВведіть 1 або 2:',
            uploadingDistributed: 'Завантаження (розподілене)...',
            uploadingPart: 'Завантаження (розподілене) «{2}»: частина {0} з {1}',
            canceled: 'Скасовано',
            uploadFailed: 'Не вдалося завантажити',
            selectDriveFirst: 'Спочатку оберіть диск',
            selectSpecificDrive: 'Оберіть конкретний диск (не “Всі диски”)',

            brandSubtitle: 'Файловий менеджер для кількох хмар',

            // common bits
            root: 'Корінь',
            free: 'вільно',
            here: 'тут',

            // auth
            authCompleted: 'Автентифікацію завершено',

            // rename op
            renaming: 'Перейменування...',

            // === Added: dialogs/menus/operations ===
            downloading: 'Завантаження...',
            download: 'Завантажити',
            downloadFolder: 'Завантажити папку (.zip)',
            downloadFailed: 'Не вдалося завантажити',
            preparingZip: 'Підготовка .zip...',
            folderZipInfo: 'Папку «{0}» буде завантажено як .zip файл. Продовжити?',
            opening: 'Відкриття...',
            opened: 'Відкрито',
            openingBrowser: 'Відкриття браузера...',
            disconnecting: 'Відключення...',
            uploading: 'Завантаження...',
            dragPreparing: 'Готую «{0}» до перетягування… Коли буде готово, перетягніть його ще раз.',
            dragReady: '«{0}» готовий: перетягніть його ще раз.',
            dragExportNotSupported: 'Цей тип файлу не експортується, тож його не можна перетягнути.',
            preparingDragOf: 'Готую до перетягування: {0}',
            readyToDragOf: 'Можна перетягувати: {0}',
            cancelRequested: 'Запит на скасування надіслано',

            // Context menu
            copyName: 'Копіювати назву',
            copyNames: 'Копіювати назви',
            copyLink: 'Копіювати посилання',
            rename: 'Перейменувати',
            delete: 'Видалити',

            // Rename + validation
            newNameTitle: 'Нова назва',
            renameFailed: 'Не вдалося перейменувати',
            renamePartly: 'Перейменовано, але частина копій цього файлу на інших дисках лишилася зі старою назвою. Перейменуйте його ще раз, щоб це виправити.',
            renameSingleOnly: 'Для перейменування оберіть один елемент',
            unsupportedItem: 'Непідтримуваний елемент',
            noDriveSelected: 'Диск не обрано',

            // Delete
            deleting: 'Видалення...',
            deleteFailed: 'Не вдалося видалити',
            movedToTrash: 'Переміщено в кошик хмари: {0}',
            confirmDelete: 'Видалити «{0}»? Видалене потрапить у кошик хмари, звідти його можна відновити.',
            confirmDeleteDistributed: 'Видалити розподілений файл «{0}»? Усі його частини потраплять у кошики своїх хмар. Щоб повернути файл, відновіть його частини й маніфести в кожній хмарі.',
            confirmRemoveDisk: 'Видалити диск «{0}»? Його акаунт буде відключено від Cloudly; файли в хмарі не зачіпаються. Розподілені файли, частини яких лежать на цьому диску, без нього не відкриються.',

            // Duplicates
            duplicatesTitle: 'Дублікати',
            duplicatesHint: 'Перевірте можливі дублікати. Можна видаляти копії, залишаючи щонайменше одну.',
            noDuplicates: 'Дублікатів не знайдено',
            duplicatesFailed: 'Не вдалося виконати пошук дублікатів',
            duplicatesScanTitle: 'Пошук дублікатів',
            duplicatesScanMsg: 'Оберіть режим сканування:',
            scanQuick: 'Швидко (назва + розмір)',
            scanDeep: 'Глибоко (хеш; повільніше)',
            scanningDuplicates: 'Пошук дублікатів...',
            scanDone: 'Пошук дублікатів завершено',
            scanningDeep: 'Глибоке сканування...',
            modeLabel: 'Режим: {0}',
            deleteThisCopy: 'Видалити цю копію',
            keepOneCopy: 'Потрібно залишити щонайменше одну копію',
            deleteConfirm: 'Видалити цю копію?\nДиск: {0}\nШлях: {1}\nКопія потрапить у кошик хмари.',
            close: 'Закрити',

            // Misc UI strings still present in DOM/attributes
            uiReady: 'Інтерфейс готовий',
            working: 'Виконується...',
            transfer: 'Передача',
            select: 'Вибір',
            expandDrives: 'Розгорнути диски',
            collapseDrives: 'Згорнути диски',
            switchLanguage: 'Змінити мову',
            uploadToSelectedDrive: 'Завантажити на обраний диск',
            findDuplicatesAcrossDrives: 'Знайти дублікати файлів серед дисків',

            // Errors
            providerNotConnected: 'Цей диск не підключено. Спершу підключіть його.',
            signInLost: 'Вхід у цей диск більше не діє: строк минув або доступ відкликано. Підключіть диск знову.',
            diskNotConnected: 'Диск «{0}» не підключено.',
            diskSignInLost: 'Вхід у диск «{0}» більше не діє: строк минув або доступ відкликано. Підключіть диск знову.',
            connectionLost: 'Зв’язок із хмарою втрачено: дані надто довго не передавалися. Перевірте інтернет і спробуйте ще раз.',
            fileChangedDuringUpload: 'Файл змінився під час завантаження, тому його не збережено. Завантажте його ще раз, коли він більше не змінюватиметься.',
            cannotReplaceFile: 'Не вдалося замінити «{0}»: файл відкритий в іншій програмі або доступний лише для читання. Його залишено без змін. Закрийте його й спробуйте ще раз або збережіть під іншою назвою.',
            localDiskFull: 'На диску цього комп\'ютера бракує місця. Звільніть місце або виберіть інше місце.',
            localNoAccess: 'Cloudly не має права записувати сюди. Виберіть іншу папку.',
            diskBusy: 'Зараз іде передача. Скасуйте її або дочекайтеся кінця, а тоді видаляйте диск.',
            diskNotFound: 'Цього диска вже немає в Cloudly.',

            // item types
            type_file: 'Файл',
            type_folder: 'Папка',
            type_disk: 'Диск',

            // progress/scan
            scan_scanningFiles: 'Сканування файлів',
            scan_scanningFilesN: 'Сканування файлів ({0}/{1})',
            scan_findingCandidates: 'Пошук кандидатів',
            scan_hashing: 'Обчислення хеша: {0}',

            // transfer
            downloaded: 'Завантажено',
            uploaded: 'Завантажено',
            uploadedDistributed: 'Завантажено (розподілене)',
            uploadedFiles: 'Завантажено файлів: {0}',
            uploadSomeFailed: 'Не завантажено ({0}):',
            dropOnlyLocalFiles: 'Сюди можна перетягнути лише файли й папки з Провідника.',
            dropBusy: 'файл відкритий в іншій програмі',
            dropNoAccess: 'немає доступу до файлу',
            dropGone: 'файлу вже немає',
            dropLink: 'посилання, пропущено',
            dropNotAFile: 'не файл і не папка',
            dropNameReserved: 'назва як у частини розподіленого файлу: спершу перейменуйте',
            nameReserved: 'Такі назви Cloudly дає частинам і маніфестам розподілених файлів. Оберіть іншу назву.',
            notAManifest: 'Цей файл названо як розподілений, але він не такий.',
            exportNotSupported: 'Google не може перетворити такий файл (форму, ярлик, сайт) на файл на комп’ютері.',
            uploadOutcomeUnknown: 'Файл передано повністю, але відповідь хмари загубилася, тож невідомо, чи вона його зберегла. Перевірте папку, перш ніж завантажувати файл знову.',
            authChanged: 'Під час передачі акаунт цього диска від’єднали або в нього увійшли знову. Спробуйте ще раз.',
            cloudGaveUp: 'Хмара не прийняла файл навіть після {0} спроб. Спробуйте пізніше.',
            zipping: 'Архівація',
            adding: 'Додавання',
            saved: 'Збережено',
            reconstructing: 'Відновлення',
            reconstructingChunk: 'Відновлення {0} (частина {1})',
            retryingIn: 'Передачу «{1}» перервано. Ще одна спроба через {0} с…',
            retryingNow: 'Ще одна спроба передати «{0}»…',
        }
    };

    function fmt(s, args) {
        return String(s).replace(/\{(\d+)\}/g, (_, i) => {
            const idx = Number(i);
            return (Number.isFinite(idx) && args && idx < args.length) ? String(args[idx]) : '';
        });
    }

    function getLang() {
        try { return localStorage.getItem(STORAGE_KEY) || 'en'; } catch { return 'en'; }
    }

    function setLang(lang) {
        try { localStorage.setItem(STORAGE_KEY, lang); } catch { /* ignore */ }
        document.documentElement.setAttribute('lang', lang === 'uk' ? 'uk' : 'en');
    }

    function t(key, ...args) {
        const lang = getLang();
        const pack = dict[lang] || dict.en;
        const val = pack[key] ?? dict.en[key] ?? key;
        return fmt(val, args);
    }

    // Translate raw strings if they are known dictionary values/keys.
    // This helps when legacy code passes an English literal.
    function tAny(input, ...args) {
        const s = String(input ?? '');
        // If caller passes a key
        if (dict.en[s] || (dict.uk && dict.uk[s])) return t(s, ...args);
        // If caller passes an English value, map it back to key
        const enPack = dict.en;
        for (const k of Object.keys(enPack)) {
            if (enPack[k] === s) return t(k, ...args);
        }
        // fallback: as-is. A finished text is not formatted again: {N} in a file name or a disk
        // alias stays (CL-063).
        return args.length ? fmt(s, args) : s;
    }

    function alertI18n(message, ...args) {
        return window.alert(tAny(message, ...args));
    }

    function confirmI18n(message, ...args) {
        return window.confirm(tAny(message, ...args));
    }

    function promptI18n(message, defaultValue = '') {
        return window.prompt(tAny(message), defaultValue);
    }

    function applyI18nToDom(root = document) {
        root.querySelectorAll('[data-i18n]').forEach((el) => {
            const key = el.getAttribute('data-i18n');
            if (!key) return;
            el.textContent = t(key);
        });
        root.querySelectorAll('[data-i18n-title]').forEach((el) => {
            const key = el.getAttribute('data-i18n-title');
            if (!key) return;
            el.setAttribute('title', t(key));
        });
        root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
            const key = el.getAttribute('data-i18n-placeholder');
            if (!key) return;
            el.setAttribute('placeholder', t(key));
        });

        const btn = document.getElementById('btn-lang');
        if (btn) btn.textContent = t('langToggle');
    }

    // init early
    setLang(getLang());
    window.i18n = { t, tAny, getLang, setLang, applyI18nToDom, alert: alertI18n, confirm: confirmI18n, prompt: promptI18n };

    // apply once DOM is ready
    document.addEventListener('DOMContentLoaded', () => {
        applyI18nToDom();
        // Shows that renderer scripts run (this used to be an inline script, which the CSP blocks).
        const alive = document.getElementById('js-alive');
        if (alive) alive.textContent = t('uiReady');
    });
})();
