"""
Drop-in custom HTTP client that points the official `twilio` Python SDK
at your local `airfiber-web` voice-api container instead of `https://api.twilio.com`.

Install in your app:
    pip install twilio

Usage:
    from twilio.rest import Client
    from twilio_python_client import LocalTwilioHttpClient

    client = Client(
        "AC_LOCAL",
        "local-api-token",
        http_client=LocalTwilioHttpClient("http://192.168.29.100:8089"),
    )

    call = client.calls.create(
        to="+919876543210",
        from_="+911234567890",
        twiml='<Response><Connect><Stream url="ws://192.168.29.100:3000/stream" /></Connect></Response>',
    )
    print(call.sid, call.status)
"""

from urllib.parse import urlparse, urlunparse
from twilio.http.http_client import TwilioHttpClient


class LocalTwilioHttpClient(TwilioHttpClient):
    def __init__(self, base_url: str, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._base = urlparse(base_url.rstrip("/"))

    def request(self, method, url, params=None, data=None, headers=None, auth=None, timeout=None, allow_redirects=False):
        parsed = urlparse(url)
        rewritten = urlunparse(
            (
                self._base.scheme,
                self._base.netloc,
                parsed.path,
                parsed.params,
                parsed.query,
                parsed.fragment,
            )
        )
        return super().request(
            method=method,
            url=rewritten,
            params=params,
            data=data,
            headers=headers,
            auth=auth,
            timeout=timeout,
            allow_redirects=allow_redirects,
        )
