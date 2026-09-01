#include "processmanager.h"

#include <QTimer>
#ifdef Q_OS_LINUX
#include <signal.h>
#endif
#ifdef Q_OS_WIN
#include <QProcessEnvironment>
#endif

ProcessManager::ProcessManager(QObject *parent) : QObject(parent)
{
    setupProcess(&m_dev, QStringLiteral("DEV"));
    setupProcess(&m_agent, QStringLiteral("AGENT"));
}

ProcessManager::~ProcessManager()
{
    stop();
}

void ProcessManager::setupProcess(QProcess *process, const QString &name)
{
    connect(process, &QProcess::readyReadStandardOutput, this, [this, process, name] {
        appendOutput(process, name, QStringLiteral("stdout"));
    });
    connect(process, &QProcess::readyReadStandardError, this, [this, process, name] {
        appendOutput(process, name, QStringLiteral("stderr"));
    });
    connect(process, &QProcess::started, this, [this, name] {
        emit stateChanged(name, QProcess::Running);
    });
    connect(process, &QProcess::stateChanged, this, [this, name](QProcess::ProcessState state) {
        emit stateChanged(name, state);
    });
    connect(process, &QProcess::errorOccurred, this, [this, process, name](QProcess::ProcessError error) {
        Q_UNUSED(error)
        emit processError(name, process->errorString());
    });
    connect(process, &QProcess::finished, this, [this, process](int, QProcess::ExitStatus) {
        appendOutput(process, process == &m_dev ? QStringLiteral("DEV") : QStringLiteral("AGENT"), QStringLiteral("stdout"));
        if (m_stopping && m_dev.state() == QProcess::NotRunning && m_agent.state() == QProcess::NotRunning) {
            m_stopping = false;
            emit allStopped();
        }
    });
}

void ProcessManager::appendOutput(QProcess *process, const QString &name, const QString &stream)
{
    const QByteArray data = stream == QStringLiteral("stderr")
        ? process->readAllStandardError() : process->readAllStandardOutput();
    if (!data.isEmpty()) emit output(name, stream, QString::fromUtf8(data));
}

bool ProcessManager::start(const QString &workingDirectory, const QString &npmPath,
                           const QProcessEnvironment &environment)
{
    if (isRunning()) return false;
    m_stopping = false;
    for (QProcess *process : {&m_dev, &m_agent}) {
        process->setWorkingDirectory(workingDirectory);
        process->setProcessEnvironment(environment);
    }
#ifdef Q_OS_LINUX
    // Create a process group so npm and the Node child it spawns can be stopped together.
    m_dev.start(QStringLiteral("setsid"), {npmPath, QStringLiteral("run"), QStringLiteral("dev")});
    m_agent.start(QStringLiteral("setsid"), {npmPath, QStringLiteral("run"), QStringLiteral("agent")});
#else
    m_dev.start(npmPath, {QStringLiteral("run"), QStringLiteral("dev")});
    m_agent.start(npmPath, {QStringLiteral("run"), QStringLiteral("agent")});
#endif
    return true;
}

void ProcessManager::terminateProcess(QProcess *process)
{
    if (process->state() == QProcess::NotRunning) return;
#ifdef Q_OS_LINUX
    const qint64 pid = process->processId();
    if (pid > 0) ::kill(-static_cast<pid_t>(pid), SIGTERM);
    if (!process->waitForFinished(2500)) {
        if (pid > 0) ::kill(-static_cast<pid_t>(pid), SIGKILL);
        process->kill();
        process->waitForFinished(1000);
    }
#else
    process->terminate();
    if (!process->waitForFinished(2500)) {
#ifdef Q_OS_WIN
        const QString pid = QString::number(process->processId());
        QProcess::execute(QStringLiteral("taskkill"), {QStringLiteral("/PID"), pid, QStringLiteral("/T"), QStringLiteral("/F")});
#endif
        process->kill();
        process->waitForFinished(1000);
    }
#endif
}

void ProcessManager::stop()
{
    if (!isRunning()) return;
    m_stopping = true;
    terminateProcess(&m_agent);
    terminateProcess(&m_dev);
    if (!m_stopping) return;
    m_stopping = false;
    emit allStopped();
}

bool ProcessManager::isRunning() const
{
    return m_dev.state() != QProcess::NotRunning || m_agent.state() != QProcess::NotRunning;
}

QProcess::ProcessState ProcessManager::devState() const { return m_dev.state(); }
QProcess::ProcessState ProcessManager::agentState() const { return m_agent.state(); }
