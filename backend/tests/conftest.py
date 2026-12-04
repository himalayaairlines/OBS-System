"""Test-wide settings, loaded before any test module."""
import os

# 7.24: the request rate limits are tested on their own (test_rate_limits);
# every other test runs many requests from one address and one token.
os.environ.setdefault("OBS_RATE_LIMIT_SIGNIN_PER_MINUTE", "0")
os.environ.setdefault("OBS_RATE_LIMIT_PER_MINUTE", "0")
os.environ.setdefault("OBS_RATE_LIMIT_ANON_PER_MINUTE", "0")
# 7.24: the monthly management report is sent by the worker; tested on its own.
os.environ.setdefault("OBS_MONTHLY_REPORT", "0")
