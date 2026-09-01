cmake_minimum_required(VERSION 3.16)
project(HTStationAgentLauncher VERSION 0.1.0 LANGUAGES CXX)

find_package(Qt6 6.5 REQUIRED COMPONENTS Core Widgets Network)

qt_standard_project_setup()

qt_add_executable(HTStationAgentLauncher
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

target_link_libraries(HTStationAgentLauncher
    PRIVATE
        Qt::Core
        Qt::Widgets
        Qt::Network
)

if (UNIX AND NOT APPLE)
    # The Debian package installs the executable in /usr/bin and bundled Qt
    # libraries in /usr/lib. Keep the installed binary independent of the
    # builder's Qt installation path.
    set_target_properties(HTStationAgentLauncher PROPERTIES
        INSTALL_RPATH "$ORIGIN/../lib"
    )
endif()

if (WIN32)
    target_link_libraries(HTStationAgentLauncher PRIVATE ole32 shell32)
endif()

install(TARGETS HTStationAgentLauncher
    BUNDLE  DESTINATION .
    RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR}
    LIBRARY DESTINATION ${CMAKE_INSTALL_LIBDIR}
)

qt_generate_deploy_app_script(
    TARGET HTStationAgentLauncher
    OUTPUT_SCRIPT deploy_script
    NO_UNSUPPORTED_PLATFORM_ERROR
)
install(SCRIPT ${deploy_script})

# Build a self-contained Debian package. The Qt deployment script above copies
# the Qt runtime libraries and platform plugins into the install tree, so
# target machines do not need a Qt compiler or Qt Creator installation.
set(CPACK_GENERATOR "DEB")
set(CPACK_PACKAGE_VENDOR "HighTorque Robotics")
set(CPACK_PACKAGE_NAME "htstation-agent-launcher")
set(CPACK_PACKAGE_DESCRIPTION_SUMMARY "HTStation station Agent launcher")
set(CPACK_PACKAGE_CONTACT "HighTorque Robotics")
set(CPACK_PACKAGE_VERSION ${PROJECT_VERSION})
set(CPACK_DEBIAN_PACKAGE_ARCHITECTURE "amd64")
set(CPACK_DEBIAN_PACKAGE_DEPENDS "libc6 (>= 2.31), libstdc++6")
include(CPack)
