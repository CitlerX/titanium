-- The program Titanium.app: starts the server and opens the page. It stays in the Dock, where a click opens the page again and Quit stops the server.
on titanium(what)
	do shell script "/bin/bash " & quoted form of POSIX path of (path to resource "run.sh") & " " & what
end titanium

on openPage()
	try
		titanium("start")
	on error reason
		activate
		display alert "Titanium could not start" message reason
		quit
	end try
end openPage

on run
	openPage()
end run

on reopen
	openPage()
end reopen

on quit
	try
		titanium("stop")
	end try
	continue quit
end quit
