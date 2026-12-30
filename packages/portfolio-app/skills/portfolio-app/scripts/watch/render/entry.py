"""Renders one email. It holds no key and has no route: only the key watch's service binding reaches it."""

import json

import jinja2
from workers import Response, WorkerEntrypoint

from templates import TEMPLATES  # written by the deploy from templates/*.j2

ENV = jinja2.Environment(loader=jinja2.DictLoader(TEMPLATES), autoescape=True, undefined=jinja2.StrictUndefined)


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        body = json.loads(await request.text())
        return Response(ENV.get_template(f"{body['template']}.html.j2").render(subject=body["subject"], **body["data"]))
