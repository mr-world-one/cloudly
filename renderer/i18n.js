(function () {
    'use strict';

    const STORAGE_KEY = 'lang';

    const dict = {
        en: {
            langToggle: 'UKR',
            providerLabel: 'Cloud',
            addDrive: 'Add drive',
            upload: 'Upload',
            duplicates: 'Duplicates',
            drivesTitle: 'Drives',
            itemsTitle: 'Files',
            nameColumn: 'Name',
            typeColumn: 'Type',
            modifiedColumn: 'Modified',
            sizeColumn: 'Size',
            navBackTitle: 'Back',
            navForwardTitle: 'Forward',
            searchPlaceholder: 'Search in this folder…',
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
            loading: 'Loading…',
            ready: 'Ready',
            error: 'Error',
            apiUnavailable: 'Cloudly did not start properly. Restart it.',
            drivesLoaded: 'Drives: {0}',
            empty: 'Nothing here',
            noMatches: 'Nothing matches the search',
            remove: 'Remove',
            driveAliasTitle: 'Drive name (leave it empty for the default one)',
            notEnoughSpaceAnywhere: 'There is not enough space for this file even on all the drives together.',
            disksUnavailable: 'Not available now (not connected or not responding): {0}',
            notEnoughSpaceWithReplica: 'There is not enough space on this drive. Upload the file in parts across your drives, each part on two of them? The file then survives the loss of one drive.',
            notEnoughSpaceNoReplica: 'There is not enough space on this drive. Upload the file in parts across your drives, each part once? If one of those drives is lost, so is the file.',
            distributedUploadChoice: 'There is not enough space on this drive. Cloudly can upload the file in parts across your drives. Choose how:',
            uploadingDistributed: 'Uploading (distributed)…',
            uploadingPart: 'Uploading "{2}" (distributed): part {0} of {1}',
            canceled: 'Canceled',
            uploadFailed: 'Upload failed',
            selectDriveFirst: 'Select a drive first',
            selectSpecificDrive: 'Select a drive in the list (not "All drives")',

            brandSubtitle: 'Multi-cloud file manager',

            // common bits
            root: 'Root',

            // auth
            authCompleted: 'Drive connected: {0}',

            // rename op
            renaming: 'Renaming…',

            // === Added: dialogs/menus/operations ===
            downloading: 'Downloading…',
            download: 'Download',
            downloadFolder: 'Download folder (.zip)',
            downloadFailed: 'Download failed',
            preparingZip: 'Preparing the .zip…',
            folderZipInfo: 'The folder "{0}" will be downloaded as one .zip file. Continue?',
            opening: 'Opening…',
            opened: 'Opened "{0}"',
            openingBrowser: 'Opening the browser…',
            disconnecting: 'Disconnecting…',
            uploading: 'Uploading…',
            dragPreparing: 'Getting "{0}" ready to drag… Drag it again once it is ready.',
            dragReady: '"{0}" is ready: drag it again.',
            dragExportNotSupported: 'This file type cannot be exported, so it cannot be dragged.',
            preparingDragOf: 'Getting ready to drag: {0}',
            readyToDragOf: 'Ready to drag: {0}',
            cancelRequested: 'Canceling…',

            // Context menu
            copyName: 'Copy name',
            copyNames: 'Copy names',
            copyLink: 'Copy link',
            rename: 'Rename',
            delete: 'Delete',

            // Rename + validation
            newNameTitle: 'New name',
            renameFailed: 'Rename failed',
            renamePartly: 'Renamed, but some copies of this file on other drives kept the old name. Rename it again to fix that.',
            renameSingleOnly: 'Select one item to rename',
            unsupportedItem: 'Unsupported item',
            noDriveSelected: 'No drive selected',

            // Delete
            deleting: 'Deleting…',
            deleteFailed: 'Delete failed',
            movedToTrash: 'Moved to the trash of its cloud: {0}',
            confirmDelete: 'Delete "{0}"? It goes to the trash of its cloud, where it can be restored.',
            confirmDeleteDistributed: 'Delete the distributed file "{0}"? All its parts go to the trash of their clouds. To get the file back, restore its parts and manifests in every cloud.',
            confirmRemoveDisk: 'Remove the drive "{0}" from Cloudly? Its account is disconnected from Cloudly; the files in the cloud stay as they are. Distributed files with parts on this drive will not open without it.',

            // Duplicates
            duplicatesTitle: 'Duplicates',
            duplicatesHint: 'These files look like duplicates. You can delete copies, but at least one of each group stays.',
            noDuplicates: 'No duplicates found',
            duplicatesFailed: 'The search for duplicates failed',
            duplicatesScanTitle: 'Find duplicates',
            duplicatesScanMsg: 'How to search:',
            scanQuick: 'Quick (by name and size)',
            scanDeep: 'Thorough (by content; slower)',
            scanningDuplicates: 'Searching for duplicates…',
            scanDone: 'The search for duplicates is finished',
            scanningDeep: 'Comparing contents…',
            modeLabel: 'Mode: {0}',
            deleteThisCopy: 'Delete this copy',
            keepOneCopy: 'At least one copy has to stay',
            deleteConfirm: 'Delete this copy?\nDrive: {0}\nPath: {1}\nIt goes to the trash of its cloud.',
            close: 'Close',

            // Misc UI strings still present in DOM/attributes
            uiReady: 'UI ready',
            working: 'Working…',
            transfer: 'Transfer',
            select: 'Select',
            expandDrives: 'Expand drives',
            collapseDrives: 'Collapse drives',
            switchLanguage: 'Switch language',
            uploadToSelectedDrive: 'Upload a file to the selected drive',
            findDuplicatesAcrossDrives: 'Find duplicate files on all drives',

            // Errors
            providerNotConnected: 'This drive is not connected. Connect it first.',
            signInLost: 'The sign-in of this drive no longer works: it expired or was revoked. Connect the drive again.',
            diskNotConnected: 'The drive "{0}" is not connected.',
            diskSignInLost: 'The sign-in of the drive "{0}" no longer works: it expired or was revoked. Connect the drive again.',
            connectionLost: 'The connection to the cloud was lost: no data moved for too long. Check the internet connection and try again.',
            fileChangedDuringUpload: 'The file changed while it was being uploaded, so it was not saved. Upload it again once it is no longer changing.',
            cannotReplaceFile: 'Could not replace "{0}": it is open in another program or read-only. It was left as it was. Close it and try again, or save under another name.',
            localDiskFull: 'There is not enough space on this computer’s disk. Free some space or choose another folder.',
            localNoAccess: 'Cloudly is not allowed to write there. Choose another folder.',
            diskBusy: 'A transfer is running. Cancel it or wait until it ends, then remove the drive.',
            diskNotFound: 'This drive is no longer in Cloudly.',

            // item types
            type_file: 'File',
            type_folder: 'Folder',
            type_disk: 'Drive',

            // progress/scan
            scan_scanningFiles: 'Scanning files',
            scan_scanningFilesN: 'Scanning files ({0}/{1})',
            scan_findingCandidates: 'Finding similar files',
            scan_hashing: 'Reading the content of "{0}"',

            // transfer
            downloaded: 'Downloaded "{0}"',
            uploaded: 'Uploaded "{0}"',
            uploadedDistributed: 'Uploaded "{0}" (distributed)',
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
            uploadOutcomeUnknown: 'The whole file was sent, but the cloud’s answer was lost, so it is not known whether the cloud saved it. Check the folder before you upload it again.',
            authChanged: 'The account of this drive was disconnected or signed in again during the transfer. Try again.',
            cloudGaveUp: 'The cloud did not take the file even after {0} tries. Try again later.',
            zipping: 'Packing "{0}" into a .zip',
            adding: 'Adding "{0}"',
            saved: 'Saved "{0}"',
            reconstructing: 'Assembling "{0}"',
            reconstructingChunk: 'Assembling "{0}" (part {1})',
            retryingIn: 'Sending "{1}" was interrupted. Trying again in {0} s…',
            retryingNow: 'Trying again to send "{0}"…',

            // CL-119
            quotaFree: '{0} free of {1}',
            sizeHere: '{0} ({1} here)',
            loadingN: 'Loading… {0} received',
            escToCancel: 'Esc to cancel',
            distributedUploadTitle: 'Upload in parts',
            withReplica: 'Each part on two drives: the file survives the loss of one drive but takes twice the space',
            withoutReplica: 'Each part once: the least space, but losing any one of the drives loses the file',
            downloadingName: 'Downloading "{0}"',
            uploadingName: 'Uploading "{0}"',
            openingName: 'Opening "{0}"',
            ariaSearch: 'Search in this folder',
            ariaNavigation: 'Back and forward',
            ariaItemsTable: 'Files of the folder',
            ariaProvidersStatus: 'State of the clouds',
            ariaTransferProgress: 'Transfer progress',
            uploadingDistributedName: 'Uploading "{0}" (distributed)',
            duplicateGroup: '{0} — {1}, {2} copies',
            chunkMissing: 'Part {0} of this distributed file could not be downloaded from any drive: it may have been deleted from the cloud, or its drive is not connected.',
            manifestInvalid: 'The description of this distributed file (its manifest) is damaged, so the file cannot be assembled.',
            reconstructSizeMismatch: 'The assembled file came out the wrong size: a part of it did not arrive whole. Try again.',
            deletePartsIncomplete: 'Not all parts of this distributed file could be deleted, so the file was kept. Try deleting it again.',
            deleteManifestIncomplete: 'The parts of this distributed file were deleted, but its manifest was not. Try deleting it again.',
            deleteDiskMissing: 'Parts of this file are on drives that are not in Cloudly: {0}. Nothing was deleted.',
            trashNotAllowed: 'Only the owner of this file can move it to the trash: someone else shared it with this account.',
            uploadOutOfSync: 'The cloud lost track of this upload. Upload the file again.',
            uploadPickGone: 'Cloudly can no longer reach the file you chose. Choose it again.',
            localWriteFailed: 'Cloudly could not write the file on this computer.',
            cloudFull: 'The storage of this cloud account is full. Free some space in it or choose another drive.',
            cloudNoAnswer: 'The cloud did not answer in time. Check the internet connection and try again.',
            manifestWithoutId: 'This distributed file has no id, so its copies on other drives cannot be found. It was not renamed.',
            diskListUnreadable: 'Cloudly could not read its list of drives at start-up, so it does not change it now. Restart Cloudly.',
            noPermission: 'This account may not change this file or folder. If it is your file, connect the drive again and allow Cloudly to change files.',
            noConnection: 'There is no connection to the cloud. Check the internet connection and try again.'
        },
        uk: {
            langToggle: 'ENG',
            providerLabel: 'Хмара',
            addDrive: 'Додати диск',
            upload: 'Вивантажити',
            duplicates: 'Дублікати',
            drivesTitle: 'Диски',
            itemsTitle: 'Файли',
            nameColumn: 'Назва',
            typeColumn: 'Тип',
            modifiedColumn: 'Змінено',
            sizeColumn: 'Розмір',
            navBackTitle: 'Назад',
            navForwardTitle: 'Вперед',
            searchPlaceholder: 'Пошук у цій папці…',
            allDrives: 'Усі диски',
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
            loading: 'Завантаження…',
            ready: 'Готово',
            error: 'Помилка',
            apiUnavailable: 'Cloudly не запустився як слід. Перезапустіть його.',
            drivesLoaded: 'Дисків: {0}',
            empty: 'Тут нічого немає',
            noMatches: 'Нічого не знайдено',
            remove: 'Вилучити',
            driveAliasTitle: 'Назва диска (залиште порожньою, щоб була стандартна)',
            notEnoughSpaceAnywhere: 'Для цього файлу бракує місця навіть на всіх дисках разом.',
            disksUnavailable: 'Зараз недоступні (не підключені або не відповідають): {0}',
            notEnoughSpaceWithReplica: 'На цьому диску бракує місця. Вивантажити файл частинами на кілька дисків, кожну частину на два з них? Тоді файл переживе втрату одного диска.',
            notEnoughSpaceNoReplica: 'На цьому диску бракує місця. Вивантажити файл частинами на кілька дисків, кожну частину один раз? Якщо один із цих дисків пропаде, пропаде й файл.',
            distributedUploadChoice: 'На цьому диску бракує місця. Cloudly може вивантажити файл частинами на кілька дисків. Оберіть як:',
            uploadingDistributed: 'Вивантаження (розподілене)…',
            uploadingPart: 'Вивантаження «{2}» (розподілене): частина {0} з {1}',
            canceled: 'Скасовано',
            uploadFailed: 'Не вдалося вивантажити',
            selectDriveFirst: 'Спершу оберіть диск',
            selectSpecificDrive: 'Оберіть диск у списку (не «Усі диски»)',

            brandSubtitle: 'Файловий менеджер для кількох хмар',

            // common bits
            root: 'Коренева папка',

            // auth
            authCompleted: 'Диск підключено: {0}',

            // rename op
            renaming: 'Перейменування…',

            // === Added: dialogs/menus/operations ===
            downloading: 'Завантаження…',
            download: 'Завантажити',
            downloadFolder: 'Завантажити папку (.zip)',
            downloadFailed: 'Не вдалося завантажити',
            preparingZip: 'Підготовка .zip…',
            folderZipInfo: 'Папку «{0}» буде завантажено одним файлом .zip. Продовжити?',
            opening: 'Відкриття…',
            opened: 'Відкрито «{0}»',
            openingBrowser: 'Відкриття браузера…',
            disconnecting: 'Відключення…',
            uploading: 'Вивантаження…',
            dragPreparing: 'Готую «{0}» до перетягування… Коли буде готово, перетягніть його ще раз.',
            dragReady: 'Файл «{0}» готовий: перетягніть його ще раз.',
            dragExportNotSupported: 'Цей тип файлу не експортується, тож його не можна перетягнути.',
            preparingDragOf: 'Готую до перетягування: {0}',
            readyToDragOf: 'Можна перетягувати: {0}',
            cancelRequested: 'Скасування…',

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
            renameSingleOnly: 'Щоб перейменувати, оберіть один елемент',
            unsupportedItem: 'Непідтримуваний елемент',
            noDriveSelected: 'Диск не обрано',

            // Delete
            deleting: 'Видалення…',
            deleteFailed: 'Не вдалося видалити',
            movedToTrash: 'Переміщено в кошик хмари: {0}',
            confirmDelete: 'Видалити «{0}»? Видалене потрапить у кошик хмари, звідти його можна відновити.',
            confirmDeleteDistributed: 'Видалити розподілений файл «{0}»? Усі його частини потраплять у кошики своїх хмар. Щоб повернути файл, відновіть його частини й маніфести в кожній хмарі.',
            confirmRemoveDisk: 'Вилучити диск «{0}» з Cloudly? Його акаунт буде відключено від Cloudly, а файли в хмарі лишаться як є. Розподілені файли, частини яких лежать на цьому диску, без нього не відкриються.',

            // Duplicates
            duplicatesTitle: 'Дублікати',
            duplicatesHint: 'Ці файли схожі на дублікати. Копії можна видаляти, але щонайменше одна з кожної групи лишиться.',
            noDuplicates: 'Дублікатів не знайдено',
            duplicatesFailed: 'Не вдалося знайти дублікати',
            duplicatesScanTitle: 'Пошук дублікатів',
            duplicatesScanMsg: 'Як шукати:',
            scanQuick: 'Швидко (за назвою й розміром)',
            scanDeep: 'Ретельно (за вмістом; повільніше)',
            scanningDuplicates: 'Пошук дублікатів…',
            scanDone: 'Пошук дублікатів завершено',
            scanningDeep: 'Порівняння вмісту…',
            modeLabel: 'Режим: {0}',
            deleteThisCopy: 'Видалити цю копію',
            keepOneCopy: 'Щонайменше одна копія має лишитися',
            deleteConfirm: 'Видалити цю копію?\nДиск: {0}\nШлях: {1}\nКопія потрапить у кошик хмари.',
            close: 'Закрити',

            // Misc UI strings still present in DOM/attributes
            uiReady: 'Інтерфейс готовий',
            working: 'Виконується…',
            transfer: 'Передача',
            select: 'Вибір',
            expandDrives: 'Розгорнути диски',
            collapseDrives: 'Згорнути диски',
            switchLanguage: 'Змінити мову',
            uploadToSelectedDrive: 'Вивантажити файл на обраний диск',
            findDuplicatesAcrossDrives: 'Знайти дублікати файлів на всіх дисках',

            // Errors
            providerNotConnected: 'Цей диск не підключено. Спершу підключіть його.',
            signInLost: 'Вхід у цей диск більше не діє: строк минув або доступ відкликано. Підключіть диск знову.',
            diskNotConnected: 'Диск «{0}» не підключено.',
            diskSignInLost: 'Вхід у диск «{0}» більше не діє: строк минув або доступ відкликано. Підключіть диск знову.',
            connectionLost: 'Зв’язок із хмарою втрачено: дані надто довго не передавалися. Перевірте інтернет і спробуйте ще раз.',
            fileChangedDuringUpload: 'Файл змінився під час вивантаження, тому його не збережено. Вивантажте його ще раз, коли він більше не змінюватиметься.',
            cannotReplaceFile: 'Не вдалося замінити «{0}»: файл відкритий в іншій програмі або доступний лише для читання. Його залишено без змін. Закрийте його й спробуйте ще раз або збережіть під іншою назвою.',
            localDiskFull: 'На диску цього комп’ютера бракує місця. Звільніть місце або оберіть іншу папку.',
            localNoAccess: 'Cloudly не має права записувати сюди. Оберіть іншу папку.',
            diskBusy: 'Зараз іде передача. Скасуйте її або дочекайтеся кінця, а тоді вилучайте диск.',
            diskNotFound: 'Цього диска вже немає в Cloudly.',

            // item types
            type_file: 'Файл',
            type_folder: 'Папка',
            type_disk: 'Диск',

            // progress/scan
            scan_scanningFiles: 'Сканування файлів',
            scan_scanningFilesN: 'Сканування файлів ({0}/{1})',
            scan_findingCandidates: 'Пошук схожих файлів',
            scan_hashing: 'Читання вмісту «{0}»',

            // transfer
            downloaded: 'Завантажено «{0}»',
            uploaded: 'Вивантажено «{0}»',
            uploadedDistributed: 'Вивантажено «{0}» (розподілено)',
            uploadedFiles: 'Вивантажено файлів: {0}',
            uploadSomeFailed: 'Не вивантажено ({0}):',
            dropOnlyLocalFiles: 'Сюди можна перетягнути лише файли й папки з Провідника.',
            dropBusy: 'файл відкритий в іншій програмі',
            dropNoAccess: 'немає доступу до файлу',
            dropGone: 'файлу вже немає',
            dropLink: 'посилання, пропущено',
            dropNotAFile: 'не файл і не папка',
            dropNameReserved: 'назва як у частини розподіленого файлу: спершу перейменуйте',
            nameReserved: 'Такі назви Cloudly дає частинам і маніфестам розподілених файлів. Оберіть іншу назву.',
            notAManifest: 'Назва цього файлу як у розподіленого, але це не розподілений файл.',
            exportNotSupported: 'Google не може перетворити такий файл (форму, ярлик, сайт) на файл на комп’ютері.',
            uploadOutcomeUnknown: 'Файл передано повністю, але відповідь хмари загубилася, тож невідомо, чи вона його зберегла. Перевірте папку, перш ніж вивантажувати файл знову.',
            authChanged: 'Під час передачі акаунт цього диска відключили або в нього увійшли знову. Спробуйте ще раз.',
            cloudGaveUp: 'Хмара не прийняла файл навіть після {0} спроб. Спробуйте пізніше.',
            zipping: 'Пакування «{0}» у .zip',
            adding: 'Додавання «{0}»',
            saved: 'Збережено «{0}»',
            reconstructing: 'Збирання «{0}»',
            reconstructingChunk: 'Збирання «{0}» (частина {1})',
            retryingIn: 'Передачу «{1}» перервано. Ще одна спроба через {0} с…',
            retryingNow: 'Ще одна спроба передати «{0}»…',

            // CL-119
            quotaFree: '{0} вільно з {1}',
            sizeHere: '{0} ({1} тут)',
            loadingN: 'Завантаження… отримано {0}',
            escToCancel: 'Esc — скасувати',
            distributedUploadTitle: 'Вивантаження частинами',
            withReplica: 'Кожна частина на двох дисках: файл переживе втрату одного диска, але займе вдвічі більше місця',
            withoutReplica: 'Кожна частина один раз: найменше місця, але файл пропаде разом із будь-яким із дисків',
            downloadingName: 'Завантаження «{0}»',
            uploadingName: 'Вивантаження «{0}»',
            openingName: 'Відкриття «{0}»',
            ariaSearch: 'Пошук у цій папці',
            ariaNavigation: 'Назад і вперед',
            ariaItemsTable: 'Файли папки',
            ariaProvidersStatus: 'Стан хмар',
            ariaTransferProgress: 'Хід передачі',
            uploadingDistributedName: 'Вивантаження «{0}» (розподілене)',
            duplicateGroup: '{0} — {1}, копій: {2}',
            chunkMissing: 'Частину {0} цього розподіленого файлу не вдалося завантажити з жодного диска: можливо, її видалили з хмари або її диск не підключено.',
            manifestInvalid: 'Опис цього розподіленого файлу (маніфест) пошкоджено, тому файл не можна зібрати.',
            reconstructSizeMismatch: 'Зібраний файл вийшов не того розміру: якась його частина надійшла не повністю. Спробуйте ще раз.',
            deletePartsIncomplete: 'Не всі частини цього розподіленого файлу вдалося видалити, тому файл залишено. Спробуйте видалити його ще раз.',
            deleteManifestIncomplete: 'Частини цього розподіленого файлу видалено, а його маніфест — ні. Спробуйте видалити його ще раз.',
            deleteDiskMissing: 'Частини цього файлу лежать на дисках, яких немає в Cloudly: {0}. Нічого не видалено.',
            trashNotAllowed: 'Перемістити цей файл у кошик може лише його власник: із цим акаунтом ним поділився хтось інший.',
            uploadOutOfSync: 'Хмара збилася з ліку під час цього вивантаження. Вивантажте файл ще раз.',
            uploadPickGone: 'Cloudly уже не має доступу до обраного файлу. Оберіть його ще раз.',
            localWriteFailed: 'Cloudly не вдалося записати файл на цей комп’ютер.',
            cloudFull: 'Сховище цього хмарного акаунта заповнене. Звільніть у ньому місце або оберіть інший диск.',
            cloudNoAnswer: 'Хмара не відповіла вчасно. Перевірте інтернет і спробуйте ще раз.',
            manifestWithoutId: 'Цей розподілений файл не має ідентифікатора, тому його копій на інших дисках не знайти. Його не перейменовано.',
            diskListUnreadable: 'Cloudly не зміг прочитати свій список дисків під час запуску, тому зараз його не змінює. Перезапустіть Cloudly.',
            noPermission: 'Цьому акаунту не можна змінювати цей файл чи папку. Якщо файл ваш, підключіть диск знову й дозвольте Cloudly змінювати файли.',
            noConnection: 'Немає зв’язку з хмарою. Перевірте інтернет і спробуйте ще раз.'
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
        root.querySelectorAll('[data-i18n-aria]').forEach((el) => {
            const key = el.getAttribute('data-i18n-aria');
            if (!key) return;
            el.setAttribute('aria-label', t(key));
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
