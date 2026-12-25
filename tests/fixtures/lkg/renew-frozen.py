"""Create an offline renewal fixture by shifting frozen service dates 28 days."""
import csv
import datetime
import io
import sys
import zipfile

with zipfile.ZipFile(sys.argv[1]) as source, zipfile.ZipFile(sys.argv[2], "w") as target:
    for info in source.infolist():
        data = source.read(info.filename)
        if info.filename == "calendar_dates.txt":
            rows = list(csv.reader(io.StringIO(data.decode("utf-8-sig"))))
            date_column = rows[0].index("date")
            for row in rows[1:]:
                date = datetime.datetime.strptime(row[date_column], "%Y%m%d").date()
                row[date_column] = (date + datetime.timedelta(days=28)).strftime("%Y%m%d")
            output = io.StringIO(newline="")
            csv.writer(output, lineterminator="\n").writerows(rows)
            data = output.getvalue().encode()
        target.writestr(info, data)
