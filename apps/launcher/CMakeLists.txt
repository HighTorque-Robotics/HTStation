cmake_minimum_required(VERSION 3.16)
project(HTStationLauncher LANGUAGES CXX)

find_package(Qt6 6.5 REQUIRED COMPONENTS Core Widgets Network)

qt_standard_project_setup()

qt_add_executable(HTStationLauncher
    WIN32 MACOSX_BUNDLE
    main.cpp
    mainwindow.cpp
    mainwindow.h
    mainwindow.ui
    processmanager.cpp
    processmanager.h
    shortcutmanager.cpp
    shortcutmanager.h
)

target_link_libraries(HTStationLauncher
    PRIVATE
        Qt::Core
        Qt::Widgets
        Qt::Network
)

if (WIN32)
    target_link_libraries(HTStationLauncher PRIVATE ole32 shell32)
endif()

install(TARGETS HTStationLauncher
    BUNDLE  DESTINATION .
    RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR}
    LIBRARY DESTINATION ${CMAKE_INSTALL_LIBDIR}
)

qt_generate_deploy_app_script(
    TARGET HTStationLauncher
    OUTPUT_SCRIPT deploy_script
    NO_UNSUPPORTED_PLATFORM_ERROR
)
install(SCRIPT ${deploy_script})
