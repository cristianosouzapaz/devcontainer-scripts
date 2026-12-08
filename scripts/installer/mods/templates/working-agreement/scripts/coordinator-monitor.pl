# The coordinator's wake for the stall reports its own tick writes: run by the engine as the mod's plugin monitor, it
# prints one line per self-written unread report, and the engine turns each line into a prompt in the session it serves.
#
#   perl coordinator-monitor.pl
#       The long-running form: the startup look, then one pass every $pass_seconds, until SIGTERM. It never exits on its own,
#       even when every read fails, and it starts no child process once the git common directory is resolved.
#   perl coordinator-monitor.pl scan [--startup]
#       The startup look when --startup is given, then exactly one pass, then exits 0.
#
# It runs in the session's working directory; CLAUDE_CODE_SESSION_ID names the session <sid> it serves. Under the records
# directory <common>/working-agreement:
#   - the role holds exactly while delegation/<sid>.json exists; while it does not, or cannot be read, a pass does nothing;
#   - a pass rewrites rung/heartbeat-<sid> with the epoch time in milliseconds, and only while the role holds;
#   - for each file <id>.<attempt>.json in mail/coordinator-<sid>/new/ whose `from` is coordinator-<sid>, a pass creates the
#     marker rung/<id>.<attempt> exclusively and prints `working-agreement: mail <id>.<attempt>` only when that create made it.
# The startup look prints the same line, with no new marker, for the lowest-sorted such file whose marker already exists:
# that report was rung before, and its wake may have been lost across a resume. A file with no marker is left to the pass,
# so a resume prints one line per unread report, never two.
#
# A printed line carries no instruction: the model reads event text as untrusted, and the mod's prompt hook delivers the mail.
# Only perl-base modules are used.
use strict;
use warnings;
use Cwd qw(getcwd);
use Fcntl qw(O_WRONLY O_CREAT O_EXCL);
use File::Spec;
use JSON::PP ();
use Time::HiRes qw(time);

# why: the coordinator's tick judges the wake off once the heartbeat is older than its own period, so a pass must come well within it.
my $pass_seconds = 2;
my $mail_pattern = qr/^(.+)\.(\d+)\.json$/;

# say_line <text>: prints one event line, unbuffered.
sub say_line {
	my ($text) = @_;
	print STDOUT "$text\n";
}

# common_dir: resolves the git common directory once, absolute against the working directory, or undef when git cannot name it.
# Notes: this is the only child process the script ever starts; its stderr is dropped so a failure stays silent.
sub common_dir {
	open(my $saved, '>&', \*STDERR) or return undef;
	open(STDERR, '>', File::Spec->devnull());
	my $is_open = open(my $git, '-|', 'git', 'rev-parse', '--git-common-dir');
	my $path = $is_open ? <$git> : undef;
	close($git) if $is_open;
	my $is_ok = $is_open && $? == 0;
	open(STDERR, '>&', $saved);
	return undef unless $is_ok && defined $path;
	chomp $path;
	return undef unless length $path;
	return File::Spec->file_name_is_absolute($path) ? $path : File::Spec->catdir(getcwd(), $path);
}

# session_id: names the session served, or undef when it is absent or could not name a single path segment.
sub session_id {
	my $sid = $ENV{CLAUDE_CODE_SESSION_ID};
	return undef unless defined $sid && length $sid && $sid !~ m{[/\0]} && $sid ne '.' && $sid ne '..';
	return $sid;
}

# is_role_held <ctx>: tells whether the session's scope record exists; any failure to stat it counts as not holding.
sub is_role_held {
	my ($ctx) = @_;
	return -e "$ctx->{root}/delegation/$ctx->{sid}.json";
}

# ensure_rung <ctx>: creates the markers directory unless it exists, and tells whether it is there.
sub ensure_rung {
	my ($ctx) = @_;
	mkdir $ctx->{root};
	mkdir $ctx->{rung};
	return -d $ctx->{rung};
}

# write_heartbeat <ctx>: replaces the heartbeat with the epoch time in milliseconds, so its mtime advances on each pass.
sub write_heartbeat {
	my ($ctx) = @_;
	my $target = "$ctx->{rung}/heartbeat-$ctx->{sid}";
	# why: the dot keeps the staged name out of the marker names the mod's pruning reads.
	my $staged = "$ctx->{rung}/.heartbeat-$ctx->{sid}.$$.tmp";
	open(my $handle, '>', $staged) or return;
	print {$handle} int(time() * 1000), "\n";
	if (!close($handle) || !rename($staged, $target)) {
		unlink $staged;
	}
}

# own_reports <ctx>: lists the unread mail files whose `from` is this coordinator's own address, as `<id>.<attempt>` names, sorted.
# Notes: a listing that fails, a file that cannot be read and one that is not a JSON object with that `from` are all skipped.
sub own_reports {
	my ($ctx) = @_;
	my $address = "coordinator-$ctx->{sid}";
	my $new = "$ctx->{root}/mail/$address/new";
	opendir(my $dir, $new) or return ();
	my @names = sort grep { $_ =~ $mail_pattern } readdir($dir);
	closedir($dir);
	my @reports;
	for my $name (@names) {
		open(my $handle, '<', "$new/$name") or next;
		my $text = do { local $/; <$handle> };
		close($handle);
		my $message = eval { JSON::PP::decode_json($text // '') };
		next unless ref $message eq 'HASH' && defined $message->{from} && !ref $message->{from};
		next unless $message->{from} eq $address;
		$name =~ $mail_pattern;
		push @reports, "$1.$2";
	}
	return @reports;
}

# startup <ctx>: prints the line again for the lowest-sorted unread report already rung, whose wake a resume may have lost.
sub startup {
	my ($ctx) = @_;
	return unless is_role_held($ctx);
	my ($rung) = grep { -e "$ctx->{rung}/$_" } own_reports($ctx);
	say_line("working-agreement: mail $rung") if defined $rung;
}

# pass <ctx>: rewrites the heartbeat and rings once for each unread report no earlier pass rang, all only while the role holds.
sub pass {
	my ($ctx) = @_;
	return unless is_role_held($ctx);
	return unless ensure_rung($ctx);
	write_heartbeat($ctx);
	for my $report (own_reports($ctx)) {
		my $handle;
		next unless sysopen($handle, "$ctx->{rung}/$report", O_WRONLY | O_CREAT | O_EXCL, 0666);
		close($handle);
		say_line("working-agreement: mail $report");
	}
}

$| = 1;
my ($mode, @options) = @ARGV;
$mode //= '';
die "usage: coordinator-monitor.pl [scan [--startup]]\n" unless $mode eq '' || $mode eq 'scan';
my $is_startup = $mode eq '' || grep { $_ eq '--startup' } @options;
my $sid = session_id();
my $common = defined $sid ? common_dir() : undef;
my $ctx;
if (defined $common) {
	my $root = "$common/working-agreement";
	$ctx = { sid => $sid, root => $root, rung => "$root/rung" };
}

if ($mode eq 'scan') {
	if (defined $ctx) {
		startup($ctx) if $is_startup;
		pass($ctx);
	}
	exit 0;
}

$SIG{TERM} = sub { exit 0 };
# why: a monitor that ends is judged dead by the coordinator, so a failing read or a crash inside one pass never ends the loop.
eval { startup($ctx) } if defined $ctx;
while (1) {
	eval { pass($ctx) } if defined $ctx;
	select(undef, undef, undef, $pass_seconds);
}
