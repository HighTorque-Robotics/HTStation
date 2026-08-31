#ifndef MAINWINDOW_H
#define MAINWINDOW_H
#include <QMainWindow>
#include <QNetworkAccessManager>
#include <QTimer>
#include "processmanager.h"
class QLineEdit; class QPlainTextEdit; class QLabel; class QPushButton; class QComboBox;
class MainWindow : public QMainWindow {
    Q_OBJECT
public: explicit MainWindow(QWidget *parent = nullptr); ~MainWindow() override;
protected: void closeEvent(QCloseEvent *event) override;
private: void chooseRoot(); void startServices(); void stopServices(); void openWeb(); void checkHealth(); void appendLog(const QString &, const QString &, const QString &); void setState(const QString &, QProcess::ProcessState); QString npmExecutable() const; QProcessEnvironment environment() const; bool validRoot(QString *) const;
 QLineEdit *m_rootEdit, *m_serverEdit; QComboBox *m_runnerCombo; QPlainTextEdit *m_devLog, *m_agentLog; QLabel *m_devState, *m_agentState; QPushButton *m_startButton, *m_stopButton; ProcessManager m_processes; QNetworkAccessManager m_network; QTimer m_healthTimer; int m_healthAttempts = 0;
};
#endif
