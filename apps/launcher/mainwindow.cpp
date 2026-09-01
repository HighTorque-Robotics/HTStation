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
#include <QNetworkReply>
#include <QPlainTextEdit>
#include <QPushButton>
#include <QSettings>
#include <QStatusBar>
#include <QSplitter>
#include <QUrl>
#include <QVBoxLayout>

static QString stateText(QProcess::ProcessState s) { return s == QProcess::Starting ? QStringLiteral("启动中") : s == QProcess::Running ? QStringLiteral("运行中") : QStringLiteral("未启动"); }

MainWindow::MainWindow(QWidget *parent) : QMainWindow(parent) {
 setWindowTitle(QStringLiteral("HTStation · Local Runtime")); resize(1080,760); auto *central=new QWidget(this); auto *layout=new QVBoxLayout(central); layout->setContentsMargins(34,28,34,28); layout->setSpacing(18);
 auto *hero=new QWidget; auto *heroLayout=new QVBoxLayout(hero); heroLayout->setContentsMargins(0,0,0,4); auto *eyebrow=new QLabel(QStringLiteral("HTSTATION  /  LOCAL RUNTIME")); eyebrow->setObjectName("eyebrow"); auto *title=new QLabel(QStringLiteral("采集平台启动器")); title->setObjectName("pageTitle"); auto *subtitle=new QLabel(QStringLiteral("启动本地服务与工位 Agent，实时掌握运行状态。")); subtitle->setObjectName("subtitle"); heroLayout->addWidget(eyebrow); heroLayout->addWidget(title); heroLayout->addWidget(subtitle); layout->addWidget(hero);
 auto *box=new QGroupBox(QStringLiteral("运行配置")); box->setObjectName("configPanel"); auto *form=new QFormLayout(box); form->setContentsMargins(20,22,20,20); form->setHorizontalSpacing(18); form->setVerticalSpacing(12); QSettings s;
 auto addRootPath=[this,form](const QString &value){ auto *row=new QWidget; auto *r=new QHBoxLayout(row); r->setContentsMargins(0,0,0,0); m_rootEdit=new QLineEdit(value); auto *b=new QPushButton(QStringLiteral("浏览")); r->addWidget(m_rootEdit); r->addWidget(b); connect(b,&QPushButton::clicked,this,&MainWindow::chooseRoot); form->addRow(QStringLiteral("HTStation 根目录"),row); };
 addRootPath(s.value("root",QCoreApplication::applicationDirPath()).toString());
 auto field=[form,&s](const QString &label,const QString &key,const QString &def,QLineEdit **out){ *out=new QLineEdit(s.value(key,def).toString()); form->addRow(label,*out); };
 field(QStringLiteral("Agent 服务地址"),"serverUrl","http://127.0.0.1:4173",&m_serverEdit); m_runnerCombo=new QComboBox; m_runnerCombo->addItem(QStringLiteral("Mock · 模拟执行"),QStringLiteral("mock")); m_runnerCombo->addItem(QStringLiteral("RoboTwin · 真实采集"),QStringLiteral("robotwin")); const int runnerIndex=m_runnerCombo->findData(s.value("runner","mock").toString()); m_runnerCombo->setCurrentIndex(runnerIndex<0?0:runnerIndex); form->addRow(QStringLiteral("Agent Runner"),m_runnerCombo); layout->addWidget(box);
 auto *buttons=new QHBoxLayout; buttons->setSpacing(10); m_startButton=new QPushButton(QStringLiteral("▶  启动服务")); m_startButton->setObjectName("primaryButton"); m_stopButton=new QPushButton(QStringLiteral("■  停止服务")); m_stopButton->setObjectName("dangerButton"); auto *open=new QPushButton(QStringLiteral("↗  打开网页")); open->setObjectName("secondaryButton"); buttons->addWidget(m_startButton); buttons->addWidget(m_stopButton); buttons->addWidget(open); buttons->addStretch(); layout->addLayout(buttons);
 auto *states=new QHBoxLayout; states->setSpacing(12); m_devState=new QLabel(QStringLiteral("●  DEV  ·  未启动")); m_devState->setObjectName("devState"); m_agentState=new QLabel(QStringLiteral("●  AGENT  ·  未启动")); m_agentState->setObjectName("agentState"); states->addWidget(m_devState); states->addWidget(m_agentState); states->addStretch(); layout->addLayout(states);
 auto *split=new QSplitter(Qt::Horizontal); split->setChildrenCollapsible(false); auto *devBox=new QGroupBox(QStringLiteral("DEV / API 服务")); devBox->setObjectName("logPanel"); auto *devLayout=new QVBoxLayout(devBox); m_devLog=new QPlainTextEdit; m_devLog->setReadOnly(true); m_devLog->setPlaceholderText(QStringLiteral("等待 DEV 输出…")); devLayout->addWidget(m_devLog); auto *agentBox=new QGroupBox(QStringLiteral("AGENT / 工位代理")); agentBox->setObjectName("logPanel"); auto *agentLayout=new QVBoxLayout(agentBox); m_agentLog=new QPlainTextEdit; m_agentLog->setReadOnly(true); m_agentLog->setPlaceholderText(QStringLiteral("等待 AGENT 输出…")); agentLayout->addWidget(m_agentLog); split->addWidget(devBox); split->addWidget(agentBox); layout->addWidget(split,1); setCentralWidget(central); m_stopButton->setEnabled(false);
 connect(m_startButton,&QPushButton::clicked,this,&MainWindow::startServices); connect(m_stopButton,&QPushButton::clicked,this,&MainWindow::stopServices); connect(open,&QPushButton::clicked,this,&MainWindow::openWeb); connect(&m_processes,&ProcessManager::output,this,&MainWindow::appendLog); connect(&m_processes,&ProcessManager::stateChanged,this,&MainWindow::setState); connect(&m_processes,&ProcessManager::processError,this,[this](const QString &n,const QString &m){appendLog(n,"stderr",m+"\n");}); connect(&m_healthTimer,&QTimer::timeout,this,&MainWindow::checkHealth);
 setStyleSheet(QStringLiteral("QMainWindow{background:#07100d;color:#edf7f1;} QWidget{font-family:'Inter','SF Pro Display','PingFang SC','Microsoft YaHei',sans-serif;font-size:13px;} QLabel#eyebrow{color:#66d9d0;font-family:monospace;font-size:10px;font-weight:700;letter-spacing:2px;} QLabel#pageTitle{color:#f4fbf7;font-size:30px;font-weight:700;margin-top:3px;} QLabel#subtitle{color:#82958c;font-size:13px;margin-top:2px;} QGroupBox{border:1px solid rgba(157,190,174,.14);border-radius:14px;background:rgba(16,27,23,.92);color:#afbeb7;font-size:12px;font-weight:650;padding-top:12px;} QGroupBox#configPanel{margin-top:3px;} QGroupBox#logPanel{padding-top:14px;} QLineEdit,QComboBox{background:#111d19;border:1px solid rgba(157,190,174,.14);border-radius:9px;color:#edf7f1;padding:8px 11px;min-height:18px;selection-background-color:#32c979;} QLineEdit:focus,QComboBox:focus{border:1px solid #76e6a6;} QComboBox::drop-down{border:0;width:28px;} QComboBox QAbstractItemView{background:#111d19;color:#edf7f1;border:1px solid rgba(157,190,174,.24);selection-background-color:#214f3b;padding:5px;} QPushButton{background:#111d19;border:1px solid rgba(157,190,174,.2);border-radius:9px;color:#d7e8df;padding:8px 15px;min-height:18px;} QPushButton:hover{border-color:rgba(118,230,166,.65);background:#162821;} QPushButton:pressed{padding-top:9px;} QPushButton:disabled{color:#53655c;border-color:rgba(157,190,174,.08);} QPushButton#primaryButton{background:#76e6a6;color:#07100d;border:0;font-weight:700;} QPushButton#primaryButton:hover{background:#9af0bd;} QPushButton#dangerButton{color:#f07777;border-color:rgba(240,119,119,.4);} QPushButton#secondaryButton{color:#66d9d0;} QLabel#devState,QLabel#agentState{background:#111d19;border:1px solid rgba(157,190,174,.14);border-radius:9px;padding:8px 13px;font-family:monospace;font-size:11px;} QLabel#devState{color:#76e6a6;} QLabel#agentState{color:#66d9d0;} QPlainTextEdit{background:#0b1512;border:0;border-radius:8px;color:#afbeb7;padding:10px;font-family:monospace;font-size:11px;selection-background-color:#214f3b;} QScrollBar:vertical{background:#0b1512;width:10px;margin:0;} QScrollBar::handle:vertical{background:#294238;border-radius:5px;min-height:24px;} QStatusBar{background:#0b1512;color:#82958c;}"));
 QString e; ShortcutManager::ensureDesktopShortcut(QCoreApplication::applicationFilePath(),m_rootEdit->text(),{},&e); if(!e.isEmpty()) statusBar()->showMessage(e);
}
MainWindow::~MainWindow()=default;
void MainWindow::chooseRoot(){auto p=QFileDialog::getExistingDirectory(this,QStringLiteral("选择 HTStation 根目录"),m_rootEdit->text());if(!p.isEmpty())m_rootEdit->setText(p);}
QString MainWindow::npmExecutable()const{return
#ifdef Q_OS_WIN
 QStringLiteral("npm.cmd")
#else
 QStringLiteral("npm")
#endif
 ;}
bool MainWindow::validRoot(QString *e)const{QDir d(m_rootEdit->text());if(!d.exists("package.json")||!d.exists("apps/api")||!d.exists("apps/station-agent")){if(e)*e=QStringLiteral("根目录不是有效的 HTStation 目录");return false;}return true;}
QProcessEnvironment MainWindow::environment()const{auto e=QProcessEnvironment::systemEnvironment();e.insert("HTSTATION_AGENT_SERVER_URL",m_serverEdit->text());e.insert("HTSTATION_AGENT_ENABLE_JOB_POLLING","true");e.insert("HTSTATION_AGENT_RUNNER",m_runnerCombo->currentData().toString());return e;}
void MainWindow::startServices(){QString e;if(!validRoot(&e)){QMessageBox::warning(this,QStringLiteral("配置错误"),e);return;}QSettings s;s.setValue("root",m_rootEdit->text());s.setValue("serverUrl",m_serverEdit->text());s.setValue("runner",m_runnerCombo->currentData().toString());if(!m_processes.start(m_rootEdit->text(),npmExecutable(),environment()))return;m_startButton->setEnabled(false);m_stopButton->setEnabled(true);m_healthAttempts=0;m_healthTimer.start(500);}
void MainWindow::stopServices(){m_healthTimer.stop();m_processes.stop();m_startButton->setEnabled(true);m_stopButton->setEnabled(false);}
void MainWindow::openWeb(){QDesktopServices::openUrl(QUrl("http://127.0.0.1:4173"));}
void MainWindow::checkHealth(){if(++m_healthAttempts>60){m_healthTimer.stop();appendLog("DEV","stderr",QStringLiteral("健康检查超时\n"));return;}auto *r=m_network.get(QNetworkRequest(QUrl("http://127.0.0.1:4173/api/v1/health")));connect(r,&QNetworkReply::finished,this,[this,r]{bool ok=r->error()==QNetworkReply::NoError&&r->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt()==200;r->deleteLater();if(ok){m_healthTimer.stop();openWeb();}});}
void MainWindow::appendLog(const QString &n,const QString &stream,const QString &text){(n=="DEV"?m_devLog:m_agentLog)->appendPlainText(QStringLiteral("[%1][%2] %3").arg(n,stream,text.trimmed()));}
void MainWindow::setState(const QString &n,QProcess::ProcessState st){(n=="DEV"?m_devState:m_agentState)->setText(QStringLiteral("●  %1  ·  %2").arg(n,stateText(st)));}
void MainWindow::closeEvent(QCloseEvent *e){m_healthTimer.stop();m_processes.stop();e->accept();}
