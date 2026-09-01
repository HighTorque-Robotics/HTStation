#ifndef SHORTCUTMANAGER_H
#define SHORTCUTMANAGER_H

#include <QString>

namespace ShortcutManager {
bool ensureDesktopShortcut(const QString &target, const QString &workingDirectory,
                           const QString &iconPath, QString *errorMessage = nullptr);
}

#endif
