#include "mainwindow.h"
#include "shortcutmanager.h"
#include <QCloseEvent>
#include <QComboBox>
#include <QCoreApplication>
#include <QDesktopServices>
#include <QDir>
#include <QFileDialog>
#include <QFormLayout>
#include <QGroupBox>
#include <QHBoxLayout>
#include <QLabel>
#include <QLineEdit>
#include <QMessageBox>
#include <QPlainTextEdit>
#include <QPushButton>
#include <QSettings>
#include <QStatusBar>
#include <QUrl>
#include <QVBoxLayout>

static QString stateText(QProcess::ProcessState state) { return state == QProcess::Starting ? QStringLiteral("启动中") : state == QProcess::Running ? QStringLiteral("运行中") : QStringLiteral("未启动"); }

MainWindow::MainWindow(QWidget *parent) : QMainWindow(parent) {
    setWindowTitle(QStringLiteral("HTStation · Station Agent")); resize(900, 680);
    auto *central = new QWidget(this); auto *layout = new QVBoxLayout(central); layout->setContentsMargins(34, 28, 34, 28); layout->setSpacing(18);
    auto *hero = new QWidget; auto *heroLayout = new QVBoxLayout(hero); heroLayout->setContentsMargins(0, 0, 0, 4);
    auto *eyebrow = new QLabel(QStringLiteral("HTSTATION  /  LOCAL RUNTIME")); eyebrow->setObjectName("eyebrow");
    auto *title = new QLabel(QStringLiteral("采集平台启动器")); title->setObjectName("pageTitle");
    auto *subtitle = new QLabel(QStringLiteral("连接中心服务，启动本机 Station Agent。")); subtitle->setObjectName("subtitle");
    heroLayout->addWidget(eyebrow); heroLayout->addWidget(title); heroLayout->addWidget(subtitle); layout->addWidget(hero);
    auto *box = new QGroupBox(QStringLiteral("运行配置")); auto *form = new QFormLayout(box); QSettings settings;
    auto *rootRow = new QWidget; auto *rootLayout = new QHBoxLayout(rootRow); rootLayout->setContentsMargins(0, 0, 0, 0); m_rootEdit = new QLineEdit(settings.value("root", QCoreApplication::applicationDirPath()).toString()); auto *browse = new QPushButton(QStringLiteral("浏览")); rootLayout->addWidget(m_rootEdit); rootLayout->addWidget(browse); form->addRow(QStringLiteral("HTStation 根目录"), rootRow); connect(browse, &QPushButton::clicked, this, &MainWindow::chooseRoot);
    m_serverEdit = new QLineEdit(settings.value("serverUrl", "http://127.0.0.1:4173").toString()); form->addRow(QStringLiteral("中心服务地址"), m_serverEdit);
    m_runnerCombo = new QComboBox; m_runnerCombo->addItem(QStringLiteral("Mock · 模拟执行"), QStringLiteral("mock")); m_runnerCombo->addItem(QStringLiteral("RoboTwin · 真实采集"), QStringLiteral("robotwin")); int runner = m_runnerCombo->findData(settings.value("runner", "mock")); m_runnerCombo->setCurrentIndex(runner < 0 ? 0 : runner); form->addRow(QStringLiteral("Agent Runner"), m_runnerCombo); layout->addWidget(box);
    auto *buttons = new QHBoxLayout; m_startButton = new QPushButton(QStringLiteral("▶  启动 Agent")); m_startButton->setObjectName("primaryButton"); m_stopButton = new QPushButton(QStringLiteral("■  停止 Agent")); m_stopButton->setObjectName("dangerButton"); auto *open = new QPushButton(QStringLiteral("↗  打开网页")); open->setObjectName("secondaryButton"); buttons->addWidget(m_startButton); buttons->addWidget(m_stopButton); buttons->addWidget(open); buttons->addStretch(); layout->addLayout(buttons);
    m_agentState = new QLabel(QStringLiteral("●  AGENT  ·  未启动")); m_agentState->setObjectName("agentState"); layout->addWidget(m_agentState);
    auto *logBox = new QGroupBox(QStringLiteral("AGENT 日志")); auto *logLayout = new QVBoxLayout(logBox); m_agentLog = new QPlainTextEdit; m_agentLog->setReadOnly(true); m_agentLog->setPlaceholderText(QStringLiteral("等待 Agent 输出…")); logLayout->addWidget(m_agentLog); layout->addWidget(logBox, 1); setCentralWidget(central); m_stopButton->setEnabled(false);
    connect(m_startButton, &QPushButton::clicked, this, &MainWindow::startAgent); connect(m_stopButton, &QPushButton::clicked, this, &MainWindow::stopAgent); connect(open, &QPushButton::clicked, this, &MainWindow::openWeb); connect(&m_processes, &ProcessManager::output, this, &MainWindow::appendLog); connect(&m_processes, &ProcessManager::stateChanged, this, &MainWindow::setState); connect(&m_processes, &ProcessManager::processError, this, [this](const QString &name, const QString &message) { appendLog(name, QStringLiteral("stderr"), message); });
    setStyleSheet(QStringLiteral("QMainWindow{background:#07100d;color:#edf7f1;} QWidget{font-family:'Inter','SF Pro Display','PingFang SC','Microsoft YaHei',sans-serif;font-size:13px;} QLabel{color:#edf7f1;} QLabel#eyebrow{color:#66d9d0;font-family:monospace;font-size:10px;font-weight:700;letter-spacing:2px;} QLabel#pageTitle{color:#f4fbf7;font-size:30px;font-weight:700;margin-top:3px;} QLabel#subtitle{color:#82958c;font-size:13px;margin-top:2px;} QGroupBox{border:1px solid rgba(157,190,174,.14);border-radius:14px;background:rgba(16,27,23,.92);color:#edf7f1;font-size:12px;font-weight:650;padding-top:12px;} QGroupBox QLabel{color:#edf7f1;} QLineEdit,QComboBox{background:#111d19;border:1px solid rgba(157,190,174,.14);border-radius:9px;color:#edf7f1;padding:8px 11px;min-height:18px;selection-background-color:#32c979;} QLineEdit:focus,QComboBox:focus{border:1px solid #76e6a6;} QComboBox QAbstractItemView{background:#111d19;color:#edf7f1;} QPushButton{background:#111d19;border:1px solid rgba(157,190,174,.2);border-radius:9px;color:#d7e8df;padding:8px 15px;min-height:18px;} QPushButton#primaryButton{background:#76e6a6;color:#07100d;font-weight:700;} QPushButton#dangerButton{color:#f07777;border-color:rgba(240,119,119,.4);} QPushButton#secondaryButton{color:#66d9d0;} QLabel#agentState{background:#111d19;border:1px solid rgba(157,190,174,.14);border-radius:9px;padding:8px 13px;color:#66d9d0;} QPlainTextEdit{background:#0b1512;border:0;border-radius:8px;color:#afbeb7;padding:10px;font-family:monospace;}"));
    QString shortcutError; ShortcutManager::ensureDesktopShortcut(QCoreApplication::applicationFilePath(), m_rootEdit->text(), {}, &shortcutError); if (!shortcutError.isEmpty()) statusBar()->showMessage(shortcutError);
}
MainWindow::~MainWindow() = default;
void MainWindow::chooseRoot() { const auto path = QFileDialog::getExistingDirectory(this, QStringLiteral("选择 HTStation 根目录"), m_rootEdit->text()); if (!path.isEmpty()) m_rootEdit->setText(path); }
QString MainWindow::npmExecutable() const {
#ifdef Q_OS_WIN
    return QStringLiteral("npm.cmd");
#else
    return QStringLiteral("npm");
#endif
}
bool MainWindow::validRoot(QString *error) const { QDir directory(m_rootEdit->text()); if (!directory.exists("package.json") || !directory.exists("apps/api") || !directory.exists("apps/station-agent")) { if (error) *error = QStringLiteral("根目录不是有效的 HTStation 目录"); return false; } return true; }
QProcessEnvironment MainWindow::environment() const { auto result = QProcessEnvironment::systemEnvironment(); result.insert("HTSTATION_AGENT_SERVER_URL", m_serverEdit->text()); result.insert("HTSTATION_AGENT_ENABLE_JOB_POLLING", "true"); result.insert("HTSTATION_AGENT_RUNNER", m_runnerCombo->currentData().toString()); return result; }
void MainWindow::startAgent() { QString error; if (!validRoot(&error)) { QMessageBox::warning(this, QStringLiteral("配置错误"), error); return; } QSettings settings; settings.setValue("root", m_rootEdit->text()); settings.setValue("serverUrl", m_serverEdit->text()); settings.setValue("runner", m_runnerCombo->currentData().toString()); if (!m_processes.start(m_rootEdit->text(), npmExecutable(), environment())) return; m_startButton->setEnabled(false); m_stopButton->setEnabled(true); openWeb(); }
void MainWindow::stopAgent() { m_processes.stop(); m_startButton->setEnabled(true); m_stopButton->setEnabled(false); }
void MainWindow::openWeb() { QDesktopServices::openUrl(QUrl(m_serverEdit->text())); }
void MainWindow::appendLog(const QString &name, const QString &stream, const QString &text) { if (name == QStringLiteral("AGENT")) m_agentLog->appendPlainText(QStringLiteral("[%1] %2").arg(stream, text.trimmed())); }
void MainWindow::setState(const QString &name, QProcess::ProcessState state) { if (name == QStringLiteral("AGENT")) m_agentState->setText(QStringLiteral("●  AGENT  ·  %1").arg(stateText(state))); }
void MainWindow::closeEvent(QCloseEvent *event) { m_processes.stop(); event->accept(); }
