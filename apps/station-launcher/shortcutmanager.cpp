#include "shortcutmanager.h"

#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QStandardPaths>

#ifdef Q_OS_WIN
#include <windows.h>
#include <shobjidl.h>
#include <objbase.h>
#endif

namespace ShortcutManager {

bool ensureDesktopShortcut(const QString &target, const QString &workingDirectory,
                           const QString &iconPath, QString *errorMessage)
{
    const QString desktop = QStandardPaths::writableLocation(QStandardPaths::DesktopLocation);
    if (desktop.isEmpty()) { if (errorMessage) *errorMessage = QStringLiteral("无法定位桌面目录"); return false; }
#ifdef Q_OS_WIN
    const QString path = QDir(desktop).filePath(QStringLiteral("HTStationAgentLauncher.lnk"));
    if (QFileInfo::exists(path)) return true;
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    IShellLinkW *link = nullptr;
    bool ok = false;
    if (SUCCEEDED(CoCreateInstance(CLSID_ShellLink, nullptr, CLSCTX_INPROC_SERVER, IID_IShellLinkW, reinterpret_cast<void **>(&link)))) {
        link->SetPath(reinterpret_cast<LPCWSTR>(target.utf16()));
        link->SetWorkingDirectory(reinterpret_cast<LPCWSTR>(workingDirectory.utf16()));
        if (!iconPath.isEmpty()) link->SetIconLocation(reinterpret_cast<LPCWSTR>(iconPath.utf16()), 0);
        IPersistFile *file = nullptr;
        if (SUCCEEDED(link->QueryInterface(IID_IPersistFile, reinterpret_cast<void **>(&file)))) {
            ok = SUCCEEDED(file->Save(reinterpret_cast<LPCOLESTR>(path.utf16()), TRUE));
            file->Release();
        }
        link->Release();
    }
    CoUninitialize();
    if (!ok && errorMessage) *errorMessage = QStringLiteral("创建 Windows 快捷方式失败");
    return ok;
#elif defined(Q_OS_LINUX)
    const QString path = QDir(desktop).filePath(QStringLiteral("HTStationAgentLauncher.desktop"));
    if (QFileInfo::exists(path)) return true;
    QFile file(path);
    if (!file.open(QIODevice::WriteOnly | QIODevice::Text)) { if (errorMessage) *errorMessage = file.errorString(); return false; }
    const QByteArray content = "[Desktop Entry]\nType=Application\nName=HTStation\nExec=\"" + target.toUtf8() + "\"\nPath=" + workingDirectory.toUtf8() + "\n" + (iconPath.isEmpty() ? QByteArray() : "Icon=" + iconPath.toUtf8() + "\n") + "Terminal=false\nCategories=Utility;\n";
    file.write(content); file.close();
    if (!file.setPermissions(QFileDevice::ReadOwner | QFileDevice::WriteOwner | QFileDevice::ExeOwner | QFileDevice::ReadGroup | QFileDevice::ExeGroup | QFileDevice::ReadOther | QFileDevice::ExeOther)) { if (errorMessage) *errorMessage = QStringLiteral("设置快捷方式权限失败"); return false; }
    return true;
#else
    Q_UNUSED(target) Q_UNUSED(workingDirectory) Q_UNUSED(iconPath)
    if (errorMessage) *errorMessage = QStringLiteral("当前平台暂未实现桌面快捷方式");
    return false;
#endif
}
}
