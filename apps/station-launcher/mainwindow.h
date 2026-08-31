#ifndef MAINWINDOW_H
#define MAINWINDOW_H

#include <QMainWindow>
#include "processmanager.h"

class QComboBox; class QLabel; class QLineEdit; class QPlainTextEdit; class QPushButton;

class MainWindow : public QMainWindow {
    Q_OBJECT
public:
    explicit MainWindow(QWidget *parent = nullptr);
    ~MainWindow() override;
protected:
    void closeEvent(QCloseEvent *event) override;
private:
    void chooseRoot(); void startAgent(); void stopAgent(); void openWeb();
    void appendLog(const QString &, const QString &, const QString &);
    void setState(const QString &, QProcess::ProcessState);
    QString npmExecutable() const; QProcessEnvironment environment() const; bool validRoot(QString *) const;
    QLineEdit *m_rootEdit; QLineEdit *m_serverEdit; QComboBox *m_runnerCombo;
    QPlainTextEdit *m_agentLog; QLabel *m_agentState; QPushButton *m_startButton; QPushButton *m_stopButton;
    ProcessManager m_processes;
};

#endif
