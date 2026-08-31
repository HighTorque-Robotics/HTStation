#ifndef PROCESSMANAGER_H
#define PROCESSMANAGER_H

#include <QObject>
#include <QProcess>

class ProcessManager : public QObject
{
    Q_OBJECT
public:
    explicit ProcessManager(QObject *parent = nullptr);
    ~ProcessManager() override;

    bool start(const QString &workingDirectory, const QString &npmPath,
               const QProcessEnvironment &environment);
    void stop();
    bool isRunning() const;
    QProcess::ProcessState devState() const;
    QProcess::ProcessState agentState() const;

signals:
    void output(const QString &processName, const QString &stream, const QString &text);
    void stateChanged(const QString &processName, QProcess::ProcessState state);
    void processError(const QString &processName, const QString &message);
    void allStopped();

private:
    void setupProcess(QProcess *process, const QString &name);
    void appendOutput(QProcess *process, const QString &name, const QString &stream);
    void terminateProcess(QProcess *process);

    QProcess m_dev;
    QProcess m_agent;
    bool m_stopping = false;
};

#endif
