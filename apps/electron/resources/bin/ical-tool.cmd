@echo off
if defined CRAFT_OFFICE_PYTHON if exist "%CRAFT_OFFICE_PYTHON%" (
  "%CRAFT_OFFICE_PYTHON%" -s "%CRAFT_SCRIPTS%\ical_tool.py" %*
  exit /b %ERRORLEVEL%
)
if defined UV_PYTHON (
  "%CRAFT_UV%" run --python "%UV_PYTHON%" "%CRAFT_SCRIPTS%\ical_tool.py" %*
) else (
  "%CRAFT_UV%" run --python 3.12 "%CRAFT_SCRIPTS%\ical_tool.py" %*
)
